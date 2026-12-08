import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { lerPdfBase64 } from './pdf';

describe('lerPdfBase64', () => {
  let pasta: string;
  beforeAll(async () => (pasta = await mkdtemp(path.join(tmpdir(), 'robo-fgts-'))));
  afterAll(() => rm(pasta, { recursive: true, force: true }));

  it('devolve o conteúdo do PDF em base64', async () => {
    const pdf = path.join(pasta, 'extrato.pdf');
    await writeFile(pdf, '%PDF-1.4 teste');

    expect(Buffer.from(await lerPdfBase64(pdf), 'base64').toString()).toBe('%PDF-1.4 teste');
  });

  it('recusa arquivo que não é PDF', async () => {
    const html = path.join(pasta, 'erro.pdf');
    await writeFile(html, '<html>erro</html>');

    await expect(lerPdfBase64(html)).rejects.toThrow('não é um PDF');
  });

  it('falha se o arquivo não existe', async () => {
    await expect(lerPdfBase64(path.join(pasta, 'nao-existe.pdf'))).rejects.toThrow();
  });
});
