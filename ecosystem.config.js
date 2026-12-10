/**
 * PM2: mantém a API do robô sempre no ar no servidor (reinicia se cair).
 *
 *   npm run build
 *   pm2 start ecosystem.config.js
 *   pm2 save
 *
 * Ver README, seção "Deixar sempre no ar (servidor)".
 */
module.exports = {
  apps: [
    {
      name: 'robo-fgts',
      script: 'dist/main.js',
      // O .env é lido da pasta em que o processo roda: sempre a pasta do robô.
      cwd: __dirname,
      // um navegador/certificado por vez: nunca rodar em cluster. Sem exec_mode o PM2
      // usa "cluster" quando há "instances", e no Windows o processo cai na hora.
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 50,
      min_uptime: 10000,
      kill_timeout: 15000, // dá tempo de fechar o navegador ao parar
      out_file: 'logs/robo-fgts.log',
      error_file: 'logs/robo-fgts-erro.log',
      time: true, // data e hora em cada linha do log
    },
  ],
};
