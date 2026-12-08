/**
 * PONTO DE ENTRADA DA API  (npm start)
 *
 * Sobe o servidor HTTP que o Portal RH vai chamar. Caminho de uma requisição:
 *
 *   Portal (Laravel)
 *     -> POST /consultas  { nis, nome, uf, inscricaoOutorgante }
 *     -> token.guard.ts             confere o token (Authorization: Bearer ...)
 *     -> ValidationPipe + dto/      valida o JSON (NIS, nome completo, UF, CNPJ)
 *     -> consulta-fgts.controller   recebe a rota
 *     -> consulta-fgts.service      coloca na fila (uma consulta por vez)
 *     -> consulta-fgts.robo         abre o Edge e faz o passo a passo no site da CAIXA
 *     <- { ..., pdf: "saida\\NOME\\NOME.pdf", pdfBase64: "JVBERi0..." }   ou erro com etapa (error.filter)
 */
import 'dotenv/config'; // carrega o .env para process.env
import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { CONFIGURACAO, type Configuracao } from './config/configuracao';

async function bootstrap() {
  // Monta a aplicação a partir do AppModule (controller + service + configuração).
  const app = await NestFactory.create(AppModule);
  const config = app.get<Configuracao>(CONFIGURACAO);
  // Sem token a API ficaria aberta a qualquer um da rede: não sobe.
  if (!config.token) throw new Error('Defina ROBO_TOKEN no .env antes de subir a API');

  // Valida todo corpo de requisição pelos DTOs; campos desconhecidos são recusados.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  // Ao parar o serviço (Ctrl+C), deixa o Nest encerrar com calma.
  app.enableShutdownHooks();

  // HOST=127.0.0.1 só aceita chamadas da própria máquina; 0.0.0.0 aceita da rede.
  await app.listen(config.porta, config.host);
  new Logger('Robo FGTS').log(`API no ar em http://${config.host}:${config.porta}`);
}

bootstrap();
