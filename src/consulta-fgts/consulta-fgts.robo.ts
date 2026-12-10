import { Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from 'playwright';
import type { Configuracao } from '../config/configuracao';
import { seletoresPadrao, type Seletores } from './seletores';
import {
  mascararNis,
  nomeArquivoPdf,
  nomeCompleto,
  normalizarNis,
  normalizarUf,
  textoContemNome,
  validarInscricao,
  validarNis,
  validarUf,
} from './utilitarios';

const ORIGENS_CAIXA = ['https://conectividadesocialv2.caixa.gov.br', 'https://sicse.caixa.gov.br'];

/**
 * No SICSE, window.print vira no-op: a tela de impressão não pode abrir a janela
 * de impressão do Windows (travaria o robô); o PDF é gerado pelo próprio robô.
 *
 * Não emular attachEvent (IE): o SICSE usa a existência dele para detectar o
 * navegador e, com ele presente, a entrada da sessão falha em loop ("Error Servidor!").
 */
const AJUSTES_SICSE = `(() => {
  if (location.hostname !== 'sicse.caixa.gov.br') return;
  window.print = () => {};
})();`;

export type EtapaErro = 'validacao' | 'configuracao' | 'login' | 'navegacao' | 'outorgante' | 'consulta' | 'impressao';

export class ConsultaFgtsError extends Error {
  constructor(
    message: string,
    readonly etapa: EtapaErro,
    readonly screenshot: string | null = null,
  ) {
    super(message);
    this.name = 'ConsultaFgtsError';
  }
}

export type OpcoesRobo = Pick<
  Configuracao,
  'navegador' | 'headless' | 'certModo' | 'certPfxPath' | 'certPfxSenha' | 'pastaSaida' | 'timeout' | 'timeoutCertificado'
> & { seletores?: Partial<Seletores> };

export interface PedidoConsulta {
  /** NIS/PIS do trabalhador. */
  nis: string;
  /** Nome completo: conferido na tela do extrato e usado no nome do PDF. */
  nome: string;
  /** UF da Base da Conta (estado onde o trabalhador está vinculado), ex.: "CE". */
  uf: string;
  /** CNPJ/CEI/CPF da empresa outorgante (cliente). Vazio = consulta como a própria empresa do certificado. */
  inscricaoOutorgante?: string;
}

export interface ResultadoConsulta {
  nis: string;
  nome: string;
  uf: string;
  inscricaoOutorgante: string | null;
  /** Caminho do PDF do extrato. */
  pdf: string;
  consultadoEm: string;
}

/**
 * ============================================================================
 *  ROBÔ DE EXTRATO FGTS  (Conectividade Social V2 + SICSE)
 * ============================================================================
 *
 * É aqui que o navegador é controlado. Os demais arquivos só preparam os dados
 * (CLI/API), validam e devolvem o resultado.
 *
 * PASSO A PASSO (cada passo está marcado no código com "PASSO N"):
 *
 *  PASSO 0  iniciar()                 abre o Edge (Playwright), prepara alertas e trace
 *  PASSO 1  abrirServicosEmpregador() tela inicial -> clica "Empregador" -> o Edge apresenta
 *                                      o certificado (escolhido pela politica-edge.reg)
 *                                      -> aparece o selectbox de serviços
 *  PASSO 2  abrirFormularioExtrato()  (só com outorgante) serviço "Acessar Empresa Outorgante"
 *                                      -> preenche CNPJ/CEI/CPF -> CONTINUAR -> tela recarrega
 *  PASSO 3  abrirFormularioExtrato()  serviço "Solicitar Extrato do Trabalhador" -> formulário
 *  PASSO 4  localizarTrabalhador()    Base da Conta (UF) + PIS -> CONTINUAR -> tela do extrato
 *  PASSO 5  localizarTrabalhador()    confere se o NOME COMPLETO aparece no extrato
 *                                      (se não aparecer, descarta: nunca gera extrato de outra pessoa)
 *  PASSO 6  salvarPdf()               "Visualizar Impressão" -> salva saida/<NOME>/<NOME>.pdf
 *  PASSO 7  encerrar()                fecha o navegador; se deu erro, guarda o trace
 *
 * Quem chama:
 *  - um trabalhador (CLI e POST /consultas):  await robo.consultar(pedido)
 *      -> faz PASSO 0, os passos 1 a 6 e o PASSO 7, mesmo se der erro
 *  - vários (POST /consultas/lote):           robo.iniciar(); várias vezes robo.consultarExtrato(); robo.encerrar()
 *      -> loga uma vez só e reaproveita a sessão
 *
 * Erros: toda falha vira ConsultaFgtsError, com a ETAPA onde aconteceu e o print
 * da tela. A API transforma a etapa em status HTTP (consulta-fgts-error.filter.ts).
 */
export class ConsultaFgtsRobo {
  private readonly logger = new Logger(ConsultaFgtsRobo.name);
  private readonly seletores: Seletores;
  /** Pasta do trabalhador em consulta (saida/<NOME>): recebe o PDF e, em caso de erro, prints e trace. */
  private pastaTrabalhador: string;
  private houveFalha = false;
  /** Caminho do trace salvo na última falha (null se não houve falha). */
  ultimoTrace: string | null = null;

  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private portal: Page | null = null;
  private sicse: Page | null = null;
  private autenticado = false;
  private ultimoAlerta: string | null = null;

  constructor(private readonly opcoes: OpcoesRobo) {
    this.seletores = { ...seletoresPadrao, ...(opcoes.seletores ?? {}) };
    this.pastaTrabalhador = opcoes.pastaSaida;
  }

  // ---------------------------------------------------------------------------
  // API pública
  // ---------------------------------------------------------------------------

  /**
   * Consulta completa de UM trabalhador: abre o navegador, faz tudo e fecha.
   * É o método que a linha de comando e o POST /consultas usam.
   */
  async consultar(pedido: PedidoConsulta): Promise<ResultadoConsulta> {
    // Valida ANTES de abrir o navegador: dado errado falha em milissegundos,
    // sem gastar uma sessão no site da CAIXA.
    this.validarPedido(pedido);
    this.definirPastaTrabalhador(pedido.nome);
    try {
      await this.iniciar(); //                       PASSO 0
      return await this.consultarExtrato(pedido); // PASSOS 1 a 6
    } finally {
      await this.encerrar(); //                      PASSO 7 (roda mesmo se der erro)
    }
  }

  /**
   * PASSO 0: abre o Edge e prepara a sessão.
   */
  async iniciar(): Promise<void> {
    this.houveFalha = false;
    this.ultimoTrace = null;
    this.logger.log(`Iniciando navegador (${this.opcoes.navegador}, headless=${this.opcoes.headless})`);

    // channel "msedge" = usa o Edge instalado no Windows (que enxerga o certificado
    // do repositório do usuário). headless=true roda sem janela.
    this.browser = await chromium.launch({ channel: this.opcoes.navegador, headless: this.opcoes.headless });

    // Contexto = um "perfil" limpo do navegador (cookies, sessão). Cada execução começa do zero.
    this.context = await this.browser.newContext(this.montarOpcoesContexto());

    // Tempo máximo de espera por qualquer elemento/tela (TIMEOUT do .env).
    this.context.setDefaultTimeout(this.opcoes.timeout);

    // Script injetado em toda página antes dela carregar (desliga o window.print no SICSE).
    await this.context.addInitScript(AJUSTES_SICSE);

    // alertas (window.alert) do site: guarda a mensagem e fecha, em qualquer aba
    this.context.on('page', p => this.registrarAlertas(p));

    // "filme" da execução: só é salvo se der erro (npm run trace saida/<NOME>/trace.zip)
    await this.context.tracing.start({ screenshots: true, snapshots: true });

    // Aba principal: começa no Conectividade Social.
    this.portal = await this.context.newPage();
  }

  /**
   * PASSOS 1 a 6 para um trabalhador, usando a sessão já aberta por iniciar().
   */
  async consultarExtrato(pedido: PedidoConsulta): Promise<ResultadoConsulta> {
    const { nis, uf, inscricaoOutorgante } = this.validarPedido(pedido);
    const nome = pedido.nome.trim();
    this.definirPastaTrabalhador(nome);
    this.logger.log(
      `Extrato do NIS ${mascararNis(nis)} (UF ${uf}` + (inscricaoOutorgante ? `, outorgante ${inscricaoOutorgante})` : ')'),
    );

    let pdf: string;
    try {
      const formulario = await this.abrirFormularioExtrato(inscricaoOutorgante); // PASSOS 1, 2 e 3
      const extrato = await this.localizarTrabalhador(formulario, nis, uf, nome); // PASSOS 4 e 5
      pdf = await this.salvarPdf(extrato, nome, nis); //                          PASSO 6
    } catch (e) {
      this.houveFalha = true; // guarda o trace na pasta do trabalhador
      throw e;
    }

    this.logger.log(`PDF salvo em ${pdf}`);
    return { nis, nome, uf, inscricaoOutorgante, pdf, consultadoEm: new Date().toISOString() };
  }

  /**
   * PASSO 7: fecha o navegador. O "trace" (filme do passo a passo, gravado desde o
   * PASSO 0) só é salvo se houve erro, na pasta do trabalhador; se deu certo, é descartado.
   */
  async encerrar(): Promise<void> {
    if (this.context) {
      if (this.houveFalha) {
        const tracePath = path.join(this.pastaTrabalhador, 'trace.zip');
        fs.mkdirSync(this.pastaTrabalhador, { recursive: true });
        await this.context.tracing.stop({ path: tracePath }).catch(() => undefined);
        this.ultimoTrace = tracePath;
        this.logger.log(`Trace salvo em ${tracePath}`);
      } else {
        await this.context.tracing.stop().catch(() => undefined); // sucesso: descarta
      }
    }
    await this.browser?.close().catch(() => undefined);
    this.browser = this.context = this.portal = this.sicse = null;
    this.autenticado = false;
  }

  // ---------------------------------------------------------------------------
  // Etapas
  // ---------------------------------------------------------------------------

  /**
   * PASSO 1: tela inicial -> "Empregador" -> certificado -> selectbox de serviços.
   *
   * O certificado não é pedido ao abrir o site, e sim ao clicar em "Empregador".
   * O Edge apresenta o certificado da TARGET sozinho por causa da política
   * AutoSelectCertificateForUrls (politica-edge.reg). Sem a política, abre a janela
   * de escolha e o robô espera até TIMEOUT_CERTIFICADO.
   * O sinal de que o certificado foi aceito é o selectbox de serviços aparecer.
   */
  private async abrirServicosEmpregador(): Promise<Locator> {
    const portal = this.exigirPortal();
    const s = this.seletores;
    const combo = s.comboServicosEmpregador(portal);

    // 1a. Abre a tela inicial (se ainda não estiver nela) e clica em "Empregador".
    await this.executarEtapa('navegacao', 'erro-tela-inicial', async () => {
      if (!(await s.menuEmpregador(portal).isVisible())) {
        this.logger.log('Acessando a tela inicial do Conectividade Social');
        await portal.goto(s.urlInicial, { waitUntil: 'domcontentloaded' });
      }
      await s.menuEmpregador(portal).click();
    });

    // 1b. Espera o certificado ser aceito. Na 1ª vez da sessão usa o tempo maior
    //     (TIMEOUT_CERTIFICADO), caso alguém precise escolher na janela.
    const espera = this.autenticado ? this.opcoes.timeout : this.opcoes.timeoutCertificado;
    if (!this.autenticado) {
      this.logger.log(`Aguardando o certificado ser escolhido (até ${Math.round(espera / 1000)}s)`);
    }
    await this.executarEtapa('login', 'erro-certificado', async () => {
      // Espera o que vier primeiro: o selectbox OU o diálogo "Manter Certificado Logado".
      const manter = s.manterCertificadoLogado(portal);
      await combo.or(manter).first().waitFor({ timeout: espera });
      if (await manter.isVisible()) await manter.click();
      // depois do certificado o Conectividade ainda abre a sessão no SICSE em segundo plano
      await portal.waitForLoadState('networkidle', { timeout: this.opcoes.timeout }).catch(() => undefined);
      await combo.waitFor();
    }).catch(e => {
      if (e instanceof ConsultaFgtsError && !this.autenticado) {
        throw new ConsultaFgtsError(
          `O selectbox de serviços não apareceu depois de clicar em Empregador: ` +
            `o certificado não foi escolhido ou não foi aceito (${e.message})`,
          'login',
          e.screenshot,
        );
      }
      throw e;
    });

    if (!this.autenticado) this.logger.log('Certificado aceito');
    this.autenticado = true;
    return combo;
  }

  /**
   * Escolhe um serviço num selectbox e devolve a aba do SICSE que abrir.
   * Usado nos PASSOS 2 e 3.
   *
   * As opções têm value no formato "NÚMERO|Comando", ex.: "24|ExtratoFgts.AcessarBaseConta".
   * O robô procura pelo Comando exato (depois do "|"), porque o número pode mudar e
   * existe uma opção parecida ("ExtratoFgtsPEF...") que não pode ser confundida.
   */
  private async escolherServico(pagina: Page, combo: Locator, servico: string): Promise<Page> {
    const s = this.seletores;
    await combo.waitFor();

    // Lê todas as opções do selectbox dentro da página e acha a do serviço.
    const valor = await combo
      .locator('option')
      .evaluateAll(
        (opcoes, alvo) =>
          opcoes.map(o => (o as HTMLOptionElement).value).find(v => v.split('|')[1] === alvo) ?? null,
        servico,
      );
    if (!valor) {
      throw new ConsultaFgtsError(
        `Serviço "${servico}" não encontrado no selectbox. O certificado tem acesso a esse serviço?`,
        'navegacao',
        await this.print(`erro-servico-${servico}`),
      );
    }

    // Escolher a opção faz o site navegar, e isso pode acontecer de 3 jeitos.
    // As 3 esperas são armadas ANTES de escolher (para não perder o evento) e
    // vale a que acontecer primeiro (primeiroNaoNulo, no fim do arquivo).
    const jaNoSicse = s.urlSicse.test(pagina.url());
    // Conectividade -> SICSE: abre na mesma aba ou numa aba nova
    const mesmaAba = jaNoSicse
      ? Promise.resolve(null)
      : pagina
          .waitForURL(s.urlSicse)
          .then(() => pagina)
          .catch(() => null);
    const novaAba = this.context!.waitForEvent('page')
      .then(async p => (await p.waitForURL(s.urlSicse), p))
      .catch(() => null);
    // dentro do SICSE a própria tela recarrega: espera o próximo carregamento
    const recarregou = jaNoSicse
      ? pagina
          .waitForEvent('load')
          .then(() => pagina)
          .catch(() => null)
      : Promise.resolve(null);

    await combo.selectOption(valor);

    const destino = await primeiroNaoNulo([mesmaAba, novaAba, recarregou]);
    if (!destino) throw new Error(`O SICSE não abriu depois de escolher o serviço "${servico}"`);

    // o SICSE faz mais de um POST ao abrir; só segue depois que a rede acalmar
    await destino.waitForLoadState('networkidle', { timeout: this.opcoes.timeout }).catch(() => undefined);
    this.sicse = destino;
    return destino;
  }

  /**
   * PASSOS 1, 2 e 3: chega ao formulário "Localização do Trabalhador".
   *
   *  - sem outorgante: selectbox do Conectividade -> "Solicitar Extrato" (direto)
   *  - com outorgante: selectbox do Conectividade -> "Acessar Empresa Outorgante"
   *                    -> CNPJ -> CONTINUAR -> selectbox do SICSE -> "Solicitar Extrato"
   */
  private async abrirFormularioExtrato(inscricaoOutorgante: string | null): Promise<Page> {
    const s = this.seletores;
    // Numa consulta em lote, fecha a aba do SICSE da consulta anterior.
    if (this.sicse && this.sicse !== this.portal && !this.sicse.isClosed()) await this.sicse.close();
    this.sicse = null;

    // PASSO 1
    const combo = await this.abrirServicosEmpregador();
    const portal = this.exigirPortal();

    // Sem outorgante: pula o PASSO 2 e vai direto ao PASSO 3.
    if (!inscricaoOutorgante) {
      return this.executarEtapa('navegacao', 'erro-abrir-extrato', async () => {
        const pagina = await this.escolherServico(portal, combo, s.servicoExtrato);
        await s.sicseCampoNis(pagina).waitFor();
        return pagina;
      });
    }

    // PASSO 2a: escolhe "Acessar Empresa Outorgante" -> abre a tela do outorgante no SICSE.
    const telaOutorgante = await this.executarEtapa('outorgante', 'erro-abrir-outorgante', () =>
      this.escolherServico(portal, combo, s.servicoOutorgante),
    );

    // PASSO 2b: preenche o CNPJ/CEI/CPF da empresa cliente e clica em CONTINUAR.
    await this.executarEtapa('outorgante', 'erro-outorgante', async () => {
      this.logger.log(`Acessando empresa outorgante ${inscricaoOutorgante}`);
      await s.outorganteCampoInscricao(telaOutorgante).fill(inscricaoOutorgante);

      this.ultimoAlerta = null;
      const recarregou = telaOutorgante.waitForEvent('load').catch(() => null);
      await s.outorganteBotaoContinuar(telaOutorgante).click();

      // PASSO 2c: deu certo se a tela recarregou; se o SICSE mostrou um alerta
      // (ex.: sem procuração, CNPJ errado), a consulta para com a mensagem do site.
      const resposta = await primeiroNaoNulo([
        this.esperarAlerta(this.opcoes.timeout).then(m => (m === null ? null : ('alerta' as const))),
        recarregou.then(r => (r ? ('recarregou' as const) : null)),
      ]);
      if (resposta === 'alerta') {
        throw new ConsultaFgtsError(
          `SICSE recusou a empresa outorgante ${inscricaoOutorgante}: ${this.ultimoAlerta}`,
          'outorgante',
          await this.print('alerta-outorgante'),
        );
      }
      if (!resposta) throw new Error('A tela não recarregou depois do CONTINUAR do outorgante');
      await telaOutorgante.waitForLoadState('networkidle', { timeout: this.opcoes.timeout }).catch(() => undefined);

      // PASSO 2d: a recusa também pode vir na "CSE - Página de Erro", sem alerta, ex.:
      // "(17000) - Não existem poderes outorgados pelo CNPJ/CEI/CPF informado." (sem procuração).
      // Sem esta checagem o robô seguiria como a própria empresa do certificado e o PIS
      // daria "não localizado", escondendo a causa real.
      const erroSicse = s.sicseMensagemErro(telaOutorgante);
      if (await erroSicse.count()) {
        const mensagem = (await erroSicse.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        throw new ConsultaFgtsError(
          `SICSE recusou a empresa outorgante ${inscricaoOutorgante}: ${mensagem}`,
          'outorgante',
          await this.print('erro-outorgante-sicse'),
        );
      }
    });

    // PASSO 3 (com outorgante): na tela recarregada, usa o selectbox do próprio SICSE
    // ("Selecione aqui o serviço desejado") para abrir "Solicitar Extrato do Trabalhador".
    return this.executarEtapa('navegacao', 'erro-abrir-extrato', async () => {
      const pagina = await this.escolherServico(
        telaOutorgante,
        s.sicseComboServicos(telaOutorgante),
        s.servicoExtrato,
      );
      await s.sicseCampoNis(pagina).waitFor();
      return pagina;
    });
  }

  /**
   * PASSOS 4 e 5: preenche o formulário, abre o extrato e confere o trabalhador.
   */
  private async localizarTrabalhador(pagina: Page, nis: string, uf: string, nome: string): Promise<Page> {
    const s = this.seletores;

    // PASSO 4: Base da Conta + PIS -> CONTINUAR.
    await this.executarEtapa('consulta', `erro-localizar-${nis}`, async () => {
      await this.escolherBaseDaConta(pagina, uf);
      // O SICSE aceita UM critério de pesquisa além da Base da Conta
      // ("Preencha apenas um dos campos para pesquisa"). Pesquisa pelo PIS, que é
      // único; o nome é conferido na tela do extrato.
      await s.sicseCampoNome(pagina).fill('');
      await s.sicseCampoNis(pagina).fill(nis);

      this.ultimoAlerta = null;
      await s.sicseBotaoPesquisar(pagina).click();

      // Espera o que vier primeiro: um alerta do SICSE, a "Página de Erro" do SICSE
      // (ex.: "(10039) - PIS/PASEP/NIT não localizado") ou o botão "Visualizar Impressão",
      // que só existe na tela do extrato.
      const resposta = await primeiroNaoNulo([
        this.esperarAlerta(this.opcoes.timeout).then(m => (m === null ? null : ('alerta' as const))),
        s
          .sicseMensagemErro(pagina)
          .waitFor({ timeout: this.opcoes.timeout })
          .then(() => 'paginaErro' as const)
          .catch(() => null),
        s
          .extratoVisualizarImpressao(pagina)
          .waitFor({ timeout: this.opcoes.timeout })
          .then(() => 'extrato' as const)
          .catch(() => null),
      ]);

      if (resposta === 'alerta') {
        throw new ConsultaFgtsError(`SICSE: ${this.ultimoAlerta}`, 'consulta', await this.print(`alerta-${nis}`));
      }
      if (resposta === 'paginaErro') {
        const mensagem = (await s.sicseMensagemErro(pagina).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        throw new ConsultaFgtsError(`SICSE: ${mensagem}`, 'consulta', await this.print(`erro-sicse-${nis}`));
      }
      if (!resposta) {
        throw new ConsultaFgtsError(
          'A tela depois do CONTINUAR não foi reconhecida como o extrato (botão "Visualizar Impressão" não encontrado). ' +
            'Veja o print para mapear essa tela em src/consulta-fgts/seletores.ts.',
          'consulta',
          await this.print(`tela-nao-reconhecida-${nis}`),
        );
      }
    });

    // PASSO 5: conferência do trabalhador. Lê todo o texto da tela do extrato e
    // exige que o nome completo pedido apareça (ignorando acentos e maiúsculas).
    // Protege contra NIS digitado errado: nunca gerar o extrato de outra pessoa.
    const texto = await pagina.locator('body').innerText().catch(() => '');
    if (!textoContemNome(texto, nome)) {
      throw new ConsultaFgtsError(
        `O nome "${nome}" não aparece no extrato deste NIS: pode ser outro trabalhador. Extrato descartado.`,
        'consulta',
        await this.print(`nome-divergente-${nis}`),
      );
    }
    this.logger.log('Trabalhador conferido pelo nome');
    return pagina;
  }

  /**
   * Parte do PASSO 4: escolhe a Base da Conta pela UF.
   * As opções mostram só as bases da empresa, com rótulo "UF-NOME" (ex.: "CE-CEARA",
   * value "CED"); o robô escolhe a que começa com "<UF>-".
   */
  private async escolherBaseDaConta(pagina: Page, uf: string): Promise<void> {
    const regiao = this.seletores.sicseRegiao(pagina);
    const opcoes = await regiao
      .locator('option')
      .evaluateAll(os => os.map(o => ({ valor: (o as HTMLOptionElement).value, rotulo: o.textContent?.trim() ?? '' })));
    const opcao = opcoes.find(o => o.valor && o.rotulo.toUpperCase().startsWith(`${uf}-`));
    if (!opcao) {
      const disponiveis = opcoes.filter(o => o.valor).map(o => o.rotulo);
      throw new ConsultaFgtsError(
        `Base da Conta para a UF "${uf}" não disponível para esta empresa. Disponíveis: ${disponiveis.join(', ') || 'nenhuma'}`,
        'consulta',
        await this.print(`erro-base-${uf}`),
      );
    }
    await regiao.selectOption(opcao.valor);
  }

  /**
   * PASSO 6: clica em "Visualizar Impressão" e salva o PDF em saida/<NOME>/<NOME>.pdf.
   *
   * O robô aceita as 3 formas que um site pode usar para "imprimir":
   *  a) baixa um arquivo (download)            -> salva o arquivo
   *  b) devolve um PDF pronto (numa aba)       -> grava os bytes do PDF
   *  c) abre uma página HTML de impressão      -> o próprio robô converte em PDF
   * No SICSE acontece o caso (c): a página de impressão é convertida em PDF A4.
   */
  private async salvarPdf(extrato: Page, nome: string, nis: string): Promise<string> {
    const context = this.context!;
    const destino = path.join(this.pastaTrabalhador, nomeArquivoPdf(nome));
    fs.mkdirSync(this.pastaTrabalhador, { recursive: true });

    return this.executarEtapa('impressao', `erro-impressao-${nis}`, async () => {
      // Arma as esperas dos 3 casos ANTES de clicar, para não perder nenhum evento.
      const limite = { timeout: this.opcoes.timeout };
      const download = extrato.waitForEvent('download', limite).catch(() => null);
      const respostaPdf = context
        .waitForEvent('response', {
          ...limite,
          predicate: r => (r.headers()['content-type'] ?? '').includes('application/pdf'),
        })
        .catch(() => null);
      const novaAba = context.waitForEvent('page', limite).catch(() => null);
      const recarregou = extrato.waitForEvent('load', limite).catch(() => null);

      await this.seletores.extratoVisualizarImpressao(extrato).click();

      const primeiro = await primeiroNaoNulo<
        | { tipo: 'download'; d: NonNullable<Awaited<typeof download>> }
        | { tipo: 'pdf'; r: NonNullable<Awaited<typeof respostaPdf>> }
        | { tipo: 'pagina'; p: Page }
      >([
        download.then(d => (d ? { tipo: 'download' as const, d } : null)),
        respostaPdf.then(r => (r ? { tipo: 'pdf' as const, r } : null)),
        novaAba.then(p => (p ? { tipo: 'pagina' as const, p } : null)),
        recarregou.then(p => (p ? { tipo: 'pagina' as const, p: extrato } : null)),
      ]);

      if (!primeiro) throw new Error('Nada aconteceu depois de clicar em "Visualizar Impressão"');

      if (primeiro.tipo === 'download') {
        await primeiro.d.saveAs(destino);
        return destino;
      }
      if (primeiro.tipo === 'pdf') {
        fs.writeFileSync(destino, await primeiro.r.body());
        return destino;
      }

      // Página: pode ser um PDF aberto no visualizador do Edge ou uma página HTML de impressão.
      const pagina = primeiro.p;
      const pdfNaAba = await respostaPdfAte(respostaPdf, 3000);
      if (pdfNaAba) {
        fs.writeFileSync(destino, await pdfNaAba.body());
        return destino;
      }
      await pagina.waitForLoadState('networkidle', limite).catch(() => undefined);
      await this.imprimirPaginaEmPdf(pagina, destino);
      return destino;
    });
  }

  /** Converte a página de impressão (HTML) em PDF. */
  private async imprimirPaginaEmPdf(pagina: Page, destino: string): Promise<void> {
    await pagina.emulateMedia({ media: 'print' });
    const opcoesPdf = { format: 'A4', printBackground: true, margin: { top: '1cm', bottom: '1cm', left: '1cm', right: '1cm' } };
    try {
      await pagina.pdf({ path: destino, ...opcoesPdf });
      return;
    } catch {
      // page.pdf() só funciona em headless; com o navegador visível usa o DevTools direto
    }
    const cdp = await this.context!.newCDPSession(pagina);
    const { data } = (await cdp.send('Page.printToPDF', {
      printBackground: true,
      paperWidth: 8.27,
      paperHeight: 11.69,
      marginTop: 0.4,
      marginBottom: 0.4,
      marginLeft: 0.4,
      marginRight: 0.4,
    })) as { data: string };
    fs.writeFileSync(destino, Buffer.from(data, 'base64'));
  }

  // ---------------------------------------------------------------------------
  // Internos
  // ---------------------------------------------------------------------------

  /**
   * Envolve cada etapa: se algo inesperado falhar (ex.: tempo esgotado esperando
   * um botão), tira um print da tela e transforma o erro em ConsultaFgtsError com
   * o nome da ETAPA. É isso que permite dizer "falhou no login" ou "falhou no outorgante".
   */
  private async executarEtapa<T>(etapa: EtapaErro, nomePrint: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ConsultaFgtsError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw new ConsultaFgtsError(msg, etapa, await this.print(nomePrint));
    }
  }

  /** Valida o pedido; devolve os campos normalizados. */
  private validarPedido(pedido: PedidoConsulta): { nis: string; uf: string; inscricaoOutorgante: string | null } {
    const nis = normalizarNis(pedido.nis);
    if (!validarNis(nis)) throw new ConsultaFgtsError(`NIS inválido: ${mascararNis(nis)}`, 'validacao');
    if (!nomeCompleto(pedido.nome)) {
      throw new ConsultaFgtsError('Informe o nome completo do trabalhador (nome e sobrenome)', 'validacao');
    }
    const uf = normalizarUf(pedido.uf);
    if (!validarUf(uf)) throw new ConsultaFgtsError(`UF inválida: "${pedido.uf}" (use a sigla, ex.: CE)`, 'validacao');

    const inscricao = normalizarNis(pedido.inscricaoOutorgante);
    if (inscricao && !validarInscricao(inscricao)) {
      throw new ConsultaFgtsError(
        `CNPJ/CEI/CPF do outorgante inválido: "${pedido.inscricaoOutorgante}"`,
        'validacao',
      );
    }
    return { nis, uf, inscricaoOutorgante: inscricao || null };
  }

  private montarOpcoesContexto(): BrowserContextOptions {
    const ctx: BrowserContextOptions = { locale: 'pt-BR', acceptDownloads: true };

    if (this.opcoes.certModo === 'pfx') {
      const { certPfxPath, certPfxSenha } = this.opcoes;
      if (!certPfxPath || !fs.existsSync(certPfxPath)) {
        throw new ConsultaFgtsError(`Certificado .pfx não encontrado: ${certPfxPath}`, 'configuracao');
      }
      ctx.clientCertificates = ORIGENS_CAIXA.map(origin => ({ origin, pfxPath: certPfxPath, passphrase: certPfxSenha }));
      this.logger.log('Certificado: arquivo .pfx');
    } else {
      // Modo "windows": o Edge usa o certificado do repositório do usuário; a
      // política AutoSelectCertificateForUrls (politica-edge.reg) escolhe sem perguntar.
      this.logger.log('Certificado: repositório do Windows');
    }
    return ctx;
  }

  /**
   * O SICSE avisa erros com window.alert ("Base da conta não selecionada", etc.).
   * Sem tratar, o alerta travaria a página. Aqui ele é fechado e a mensagem fica
   * guardada em ultimoAlerta, para virar a mensagem de erro da etapa.
   */
  private registrarAlertas(page: Page): void {
    page.on('dialog', dialog => {
      this.ultimoAlerta = dialog.message();
      this.logger.warn(`Alerta do site: ${this.ultimoAlerta}`);
      dialog.dismiss().catch(() => undefined);
    });
  }

  private async esperarAlerta(limiteMs: number): Promise<string | null> {
    const fim = Date.now() + limiteMs;
    while (Date.now() < fim) {
      if (this.ultimoAlerta !== null) return this.ultimoAlerta;
      await new Promise(r => setTimeout(r, 200));
    }
    return this.ultimoAlerta;
  }

  /** saida/<NOME COMPLETO>: mesma normalização do nome do PDF (sem acento, maiúsculo). */
  private definirPastaTrabalhador(nome: string): void {
    this.pastaTrabalhador = path.join(this.opcoes.pastaSaida, nomeArquivoPdf(nome).replace(/\.pdf$/, ''));
  }

  private exigirPortal(): Page {
    if (!this.portal) throw new ConsultaFgtsError('Navegador não iniciado (chame iniciar() antes)', 'configuracao');
    return this.portal;
  }

  private async print(nome: string): Promise<string | null> {
    const page = this.sicse && !this.sicse.isClosed() ? this.sicse : this.portal;
    if (!page || page.isClosed()) return null;
    fs.mkdirSync(this.pastaTrabalhador, { recursive: true });
    const arquivo = path.join(this.pastaTrabalhador, `${nome}.png`);
    await page.screenshot({ path: arquivo, fullPage: true }).catch(() => undefined);
    return arquivo;
  }
}

/**
 * "Corrida" entre várias esperas: devolve o resultado da primeira que acontecer de
 * verdade (valor não nulo). Se todas desistirem (null), devolve null.
 * Ex.: depois do CONTINUAR, ou vem um alerta, ou vem a tela do extrato; o que vier primeiro decide.
 */
function primeiroNaoNulo<T>(promessas: Promise<T | null>[]): Promise<T | null> {
  return new Promise(resolve => {
    let pendentes = promessas.length;
    if (!pendentes) resolve(null);
    for (const p of promessas) {
      p.then(
        v => (v !== null ? resolve(v) : --pendentes === 0 && resolve(null)),
        () => --pendentes === 0 && resolve(null),
      );
    }
  });
}

/** Espera a resposta em PDF por até `ms`; null se não vier. */
function respostaPdfAte<T>(promessa: Promise<T | null>, ms: number): Promise<T | null> {
  return Promise.race([promessa, new Promise<null>(r => setTimeout(() => r(null), ms))]);
}
