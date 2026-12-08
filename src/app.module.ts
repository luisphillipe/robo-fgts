import { Module } from '@nestjs/common';
import { CONFIGURACAO, carregarConfiguracao } from './config/configuracao';
import { ConsultaFgtsController } from './consulta-fgts/consulta-fgts.controller';
import { ConsultaFgtsService } from './consulta-fgts/consulta-fgts.service';

/**
 * Módulo raiz do NestJS: diz quais peças compõem a API.
 *  - controller: as rotas HTTP
 *  - CONFIGURACAO: o .env lido e validado uma vez, entregue a quem pedir
 *  - ConsultaFgtsService: a fila que cria e usa o robô
 */
@Module({
  controllers: [ConsultaFgtsController],
  providers: [{ provide: CONFIGURACAO, useFactory: () => carregarConfiguracao() }, ConsultaFgtsService],
})
export class AppModule {}
