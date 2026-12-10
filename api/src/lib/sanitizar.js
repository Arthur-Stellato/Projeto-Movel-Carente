function sanitizarUsuario(usuario) {
  const { senhaHash, ...resto } = usuario;
  return resto;
}

// Pra qualquer valor controlado pelo cliente (user-agent, IP) que entre em HTML
// de e-mail — sem isso, um user-agent com <tags> viraria conteúdo no e-mail do dono.
function escaparHtml(valor) {
  return String(valor ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

module.exports = { sanitizarUsuario, escaparHtml };