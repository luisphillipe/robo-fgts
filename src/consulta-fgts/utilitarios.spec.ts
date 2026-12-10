import {
  converterMoedaBR,
  mascararNis,
  nomeCompleto,
  nomesConferem,
  normalizarNis,
  nomeArquivoPdf,
  normalizarNome,
  textoContemNome,
  validarInscricao,
  validarNis,
  validarUf,
} from './utilitarios';

describe('utilitarios', () => {
  describe('validarNis', () => {
    it('aceita NIS com dígito verificador correto, com ou sem pontuação', () => {
      expect(validarNis('12345678900')).toBe(true);
      expect(validarNis('123.45678.90-0')).toBe(true);
    });

    it('recusa dígito verificador errado', () => {
      expect(validarNis('12345678901')).toBe(false);
    });

    it('recusa tamanho errado, vazio e dígitos repetidos', () => {
      expect(validarNis('1234567890')).toBe(false);
      expect(validarNis('')).toBe(false);
      expect(validarNis(undefined)).toBe(false);
      expect(validarNis('11111111111')).toBe(false);
    });
  });

  it('normalizarNis remove tudo que não é dígito', () => {
    expect(normalizarNis(' 123.45678.90-0 ')).toBe('12345678900');
  });

  describe('converterMoedaBR', () => {
    it.each([
      ['R$ 15.432,87', 15432.87],
      ['R$ 0,00', 0],
      ['1.000.000,5', 1000000.5],
      ['R$ -12,30', -12.3],
    ])('%s -> %d', (texto, esperado) => {
      expect(converterMoedaBR(texto)).toBe(esperado);
    });

    it('texto sem número vira NaN', () => {
      expect(converterMoedaBR('indisponível')).toBeNaN();
      expect(converterMoedaBR(null)).toBeNaN();
    });
  });

  describe('nomes', () => {
    it('normalizarNome tira acento, caixa e espaços extras', () => {
      expect(normalizarNome('  José  da Conceição ')).toBe('JOSE DA CONCEICAO');
    });

    it('nomeCompleto exige pelo menos duas palavras', () => {
      expect(nomeCompleto('Maria Souza')).toBe(true);
      expect(nomeCompleto('Maria')).toBe(false);
      expect(nomeCompleto('')).toBe(false);
    });

    it('nomesConferem ignora acento e caixa', () => {
      expect(nomesConferem('José da Conceição', 'JOSE DA CONCEICAO')).toBe(true);
    });

    it('nomesConferem recusa nomes diferentes, parciais ou vazios', () => {
      expect(nomesConferem('Maria Souza', 'Maria Souza Lima')).toBe(false);
      expect(nomesConferem('Maria Souza', 'Mario Souza')).toBe(false);
      expect(nomesConferem('', '')).toBe(false);
    });
  });

  describe('textoContemNome', () => {
    const tela = 'Extrato do Trabalhador\nNome: MARIA CONCEIÇÃO SOUZA LIMA  PIS: 123.45678.90-0';

    it('acha o nome completo no texto da tela, ignorando acento e caixa', () => {
      expect(textoContemNome(tela, 'Maria Conceicao Souza Lima')).toBe(true);
    });

    it('não aceita nome diferente nem pedaço de palavra', () => {
      expect(textoContemNome(tela, 'Maria Conceicao Lima')).toBe(false);
      expect(textoContemNome('ANA MARIA SOUZAS', 'Maria Souza')).toBe(false);
      expect(textoContemNome(tela, '')).toBe(false);
    });

    it('aceita o nome sem as partículas (DA, DE, DOS...) de um dos lados', () => {
      const caixa = 'Nome: PATRICIA MOREIRA SILVA PIS/PASEP/NIT: 237.94536.80-7';
      expect(textoContemNome(caixa, 'Patricia Moreira da Silva')).toBe(true);
      expect(textoContemNome('Nome: JOSE DOS SANTOS E SOUZA', 'Jose Santos Souza')).toBe(true);
    });

    it('sem as partículas, as outras palavras continuam obrigatórias', () => {
      const caixa = 'Nome: PATRICIA MOREIRA SILVA PIS/PASEP/NIT: 237.94536.80-7';
      expect(textoContemNome(caixa, 'Patricia da Silva')).toBe(false);
      expect(textoContemNome(caixa, 'Patricia Moreira da Silva Costa')).toBe(false);
      expect(textoContemNome('Nome: MARIA SILVA', 'Maria da Costa')).toBe(false);
    });
  });

  it('validarInscricao aceita CPF, CEI e CNPJ (só tamanho)', () => {
    expect(validarInscricao('111.444.777-35')).toBe(true);
    expect(validarInscricao('123456789012')).toBe(true);
    expect(validarInscricao('11.222.333/0001-81')).toBe(true);
    expect(validarInscricao('123')).toBe(false);
    expect(validarInscricao('00000000000000')).toBe(false);
  });

  it('validarUf aceita só siglas de estados reais', () => {
    expect(validarUf('ce')).toBe(true);
    expect(validarUf(' DF ')).toBe(true);
    expect(validarUf('CEA')).toBe(false);
    expect(validarUf('XX')).toBe(false);
    expect(validarUf('')).toBe(false);
  });

  it('nomeArquivoPdf gera nome seguro', () => {
    expect(nomeArquivoPdf('Maria Conceição / Souza')).toBe('MARIA CONCEICAO SOUZA.pdf');
  });

  it('mascararNis esconde o miolo do NIS', () => {
    expect(mascararNis('12345678900')).toBe('123.*****.90-0');
    expect(mascararNis('123')).toBe('***');
  });
});
