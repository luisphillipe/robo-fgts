import { readFile } from 'node:fs/promises';

/**
 * Lê o PDF gerado pelo robô e devolve em base64, para ir na resposta da API
 * (o portal pode estar em outro servidor e não enxerga a pasta saida/).
 * Recusa arquivo vazio ou que não seja PDF, para o portal nunca gravar lixo.
 */
export async function lerPdfBase64(caminho: string): Promise<string> {
  const conteudo = await readFile(caminho);
  if (conteudo.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error(`o arquivo ${caminho} não é um PDF`);
  }
  return conteudo.toString('base64');
}
