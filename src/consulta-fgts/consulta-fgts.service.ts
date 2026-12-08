import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONFIGURACAO, type Configuracao } from '../config/configuracao';
import { ConsultaFgtsError, ConsultaFgtsRobo, type PedidoConsulta, type ResultadoConsulta } from './consulta-fgts.robo';
import { lerPdfBase64 } from './pdf';

/**
 * O que a API devolve: o resultado do robô + o próprio PDF em base64.
 * O portal pode estar em outro servidor e não enxerga a pasta saida/ do robô,
 * então o arquivo vai junto na resposta (um extrato tem ~70 KB).
 */
export type ResultadoApi = ResultadoConsulta & { pdfBase64: string };

export type ItemLote =
  | { nis: string; sucesso: true; resultado: ResultadoApi }
  | { nis: string; sucesso: false; etapa: string; erro: string; screenshot: string | null };

/** Falhas que derrubam a sessão inteira: não adianta tentar os próximos NIS. */
const ETAPAS_FATAIS = new Set(['configuracao', 'login', 'navegacao']);

/**
 * Fica entre a API e o robô.
 *
 * Por que uma fila? O site da CAIXA não aceita duas sessões do mesmo certificado
 * ao mesmo tempo. Se o portal mandar 3 pedidos juntos, eles rodam um depois do
 * outro; cada requisição HTTP fica esperando a sua vez e recebe o próprio resultado.
 *
 * - consultar():      um trabalhador = um navegador aberto e fechado
 * - consultarLote():  vários trabalhadores na mesma sessão (loga uma vez). Se um
 *                     falhar por motivo do trabalhador (ex.: NIS não encontrado), segue
 *                     para o próximo; se falhar o login/navegação, para tudo.
 */
@Injectable()
export class ConsultaFgtsService {
  private readonly logger = new Logger(ConsultaFgtsService.name);
  /** O site da CAIXA não aguenta sessões paralelas: uma consulta (ou lote) por vez. */
  private fila: Promise<unknown> = Promise.resolve();
  private aguardando = 0;

  constructor(@Inject(CONFIGURACAO) private readonly config: Configuracao) {}

  get consultasNaFila(): number {
    return this.aguardando;
  }

  consultar(pedido: PedidoConsulta): Promise<ResultadoApi> {
    return this.enfileirar(async () => comPdf(await this.criarRobo().consultar(pedido)));
  }

  /** Vários NIS numa sessão só (loga uma vez). */
  consultarLote(pedidos: PedidoConsulta[]): Promise<ItemLote[]> {
    return this.enfileirar(async () => {
      const robo = this.criarRobo();
      const itens: ItemLote[] = [];
      try {
        await robo.iniciar();
        for (const pedido of pedidos) {
          try {
            itens.push({ nis: pedido.nis, sucesso: true, resultado: await comPdf(await robo.consultarExtrato(pedido)) });
          } catch (e) {
            if (!(e instanceof ConsultaFgtsError) || ETAPAS_FATAIS.has(e.etapa)) throw e;
            itens.push({ nis: pedido.nis, sucesso: false, etapa: e.etapa, erro: e.message, screenshot: e.screenshot });
          }
        }
        return itens;
      } finally {
        await robo.encerrar();
      }
    });
  }

  private criarRobo(): ConsultaFgtsRobo {
    return new ConsultaFgtsRobo(this.config);
  }

  /**
   * A fila é uma "corrente" de promessas: cada tarefa nova só começa quando a
   * anterior termina (com sucesso ou erro). O erro de uma não quebra a corrente.
   */
  private enfileirar<T>(tarefa: () => Promise<T>): Promise<T> {
    this.aguardando++;
    if (this.aguardando > 1) this.logger.log(`Consulta na fila (${this.aguardando - 1} à frente)`);
    const execucao = this.fila.then(tarefa).finally(() => this.aguardando--);
    this.fila = execucao.catch(() => undefined);
    return execucao;
  }
}

/** Anexa o PDF gerado (lido da pasta saida/) em base64. */
async function comPdf(resultado: ResultadoConsulta): Promise<ResultadoApi> {
  try {
    return { ...resultado, pdfBase64: await lerPdfBase64(resultado.pdf) };
  } catch (e) {
    throw new ConsultaFgtsError(`PDF gerado, mas não foi possível lê-lo em ${resultado.pdf}: ${(e as Error).message}`, 'impressao');
  }
}
