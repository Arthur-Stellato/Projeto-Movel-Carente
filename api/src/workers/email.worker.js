require('dotenv').config();
const { Worker } = require('bullmq');
const conexaoRedis = require('../lib/redis');
const { enviarEmail } = require('../lib/email');
const { iniciarDispatcherOutbox } = require('../lib/outboxDispatcher');
const { limparEventosAcessoAntigos } = require('../lib/eventosAcesso');
const logger = require('../lib/logger');

const worker = new Worker(
  'emails',
  async (job) => {
    const { para, assunto, html, texto } = job.data;
    logger.info({ para, tarefaId: job.id }, '[EMAIL WORKER] Enviando email');
    await enviarEmail({ para, assunto, html, texto });
    logger.info({ para, tarefaId: job.id }, '[EMAIL WORKER] Email enviado com sucesso');
  },
  { connection: conexaoRedis }
);

worker.on('failed', (job, err) => {
  logger.error({ err, tarefaId: job.id }, '[EMAIL WORKER] Falha ao enviar email');
});

logger.info('[EMAIL WORKER] Aguardando emails para enviar...');

// Roda no mesmo processo do worker de email (não é um Job do BullMQ — é um
// polling simples na tabela de outbox, ver src/lib/outboxDispatcher.js).
// É este loop quem de fato chama enfileirarEmail() pro BullMQ agora — os
// services (auth.service.js) só gravam o evento pendente, nunca enfileiram
// direto, então uma queda do Redis nunca mais trava um request HTTP.
iniciarDispatcherOutbox();
logger.info('[EMAIL WORKER] Dispatcher de outbox iniciado');

// Retenção dos eventos de acesso (6 meses, ADR de dispositivos): uma limpeza por
// dia, no mesmo processo — sem cron nem job novo. Roda uma vez no boot também.
// ponytail: se o worker reiniciar toda hora, a limpeza roda a cada boot (inofensivo,
// é um deleteMany indexado por criado_em).
const UM_DIA_MS = 24 * 60 * 60 * 1000;
const limparEventos = () =>
  limparEventosAcessoAntigos()
    .then((n) => n > 0 && logger.info({ removidos: n }, '[eventosAcesso] Eventos antigos removidos'))
    .catch((err) => logger.error({ err }, '[eventosAcesso] Falha na limpeza de eventos antigos'));
setInterval(limparEventos, UM_DIA_MS);
limparEventos();