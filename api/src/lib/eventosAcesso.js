const prisma = require('./prisma');
const logger = require('./logger');

const RETENCAO_EVENTOS_MESES = 6;

// Nome legível do aparelho a partir do user-agent ("Chrome no Windows"). Regex
// simples de propósito, sem biblioteca de parsing: é só um rótulo pra o dono
// reconhecer o aparelho na lista — a ordem importa (Edge e Opera também dizem
// "Chrome" no user-agent, e o Chrome também diz "Safari").
function nomeDoDispositivo(userAgent = '') {
  const navegador = /Edg\//.test(userAgent) ? 'Edge'
    : /OPR\/|Opera/.test(userAgent) ? 'Opera'
    : /Firefox\//.test(userAgent) ? 'Firefox'
    : /Chrome\//.test(userAgent) ? 'Chrome'
    : /Safari\//.test(userAgent) ? 'Safari'
    : 'Navegador';
  const sistema = /Windows/.test(userAgent) ? 'Windows'
    : /Android/.test(userAgent) ? 'Android'
    : /iPhone|iPad/.test(userAgent) ? 'iOS'
    : /Mac OS X/.test(userAgent) ? 'macOS'
    : /Linux/.test(userAgent) ? 'Linux'
    : 'sistema desconhecido';
  return `${navegador} em ${sistema}`;
}

// Log de segurança nunca pode derrubar o login: se gravar o evento falhar, loga e
// segue. (Os eventos que entram dentro de uma transação — confirmação e revogação —
// usam prisma.eventoAcesso.create direto, pra ficarem atômicos com a mudança.)
async function registrarEventoAcesso({ usuarioId, dispositivoId = null, tipo, ipOrigem, userAgent }) {
  try {
    await prisma.eventoAcesso.create({
      data: { usuarioId, dispositivoId, tipo, ipOrigem, userAgent: userAgent ? userAgent.slice(0, 255) : null },
    });
  } catch (err) {
    logger.warn({ err, usuarioId, tipo }, '[eventosAcesso] Falha ao registrar evento de acesso');
  }
}

// Retenção de 6 meses definida na ADR de dispositivos. Chamada pelo worker 1x por dia.
async function limparEventosAcessoAntigos() {
  const limite = new Date();
  limite.setMonth(limite.getMonth() - RETENCAO_EVENTOS_MESES);
  const { count } = await prisma.eventoAcesso.deleteMany({ where: { criadoEm: { lt: limite } } });
  return count;
}

module.exports = { nomeDoDispositivo, registrarEventoAcesso, limparEventosAcessoAntigos, RETENCAO_EVENTOS_MESES };
