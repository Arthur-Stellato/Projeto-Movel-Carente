import { io } from 'socket.io-client';
import { api, API_URL, getAccessToken, notificarLogout, tentarRenovarToken } from './api';

export const chatService = {
  async buscarMensagens(solicitacaoId) {
    const resposta = await api.get(`/solicitacoes/${solicitacaoId}/mensagens`);
    return resposta.data;
  },

  async enviarMensagem(solicitacaoId, conteudo) {
    const resposta = await api.post(`/solicitacoes/${solicitacaoId}/mensagens`, { conteudo });
    return resposta.data.mensagem;
  },

  conectarSocket() {
    const socket = io(API_URL, {
      // Função (não objeto): o socket.io chama a cada (re)conexão, então sempre manda o
      // access token ATUAL. Com objeto estático ele reenviaria o token antigo, já expirado.
      auth: (enviar) => enviar({ token: getAccessToken() }),
      transports: ['websocket', 'polling'],
      reconnection: true,
    });

    // O handshake do backend confere o token E o aparelho no banco, e recusa com um
    // `codigo` em err.data. Quando recusa, o socket.io NÃO tenta de novo sozinho; quando
    // o servidor derruba um socket já aberto (aparelho revogado, senha trocada...) também
    // não. Então decidimos aqui:
    //   TOKEN_AUSENTE / TOKEN_INVALIDO → token expirou: renova e reconecta uma vez;
    //   SESSAO_ENCERRADA → aparelho revogado ou conta desativada: encerra a sessão local;
    //   derrubado pelo servidor → tenta renovar a sessão; se ela morreu, o refresh falha
    //     e o handshake seguinte devolve SESSAO_ENCERRADA.
    // Qualquer outro erro (ERRO_INTERNO, rede) fica como está: sem socket, o Chat usa REST.
    let jaTentouRenovar = false; // evita laço se o servidor continuar recusando após renovar
    let fechadoPelaTela = false; // o Chat saiu da tela: não reabrir um socket que ninguém usa mais
    const desconectarOriginal = socket.disconnect.bind(socket);
    socket.disconnect = () => {
      fechadoPelaTela = true;
      return desconectarOriginal();
    };
    socket.on('connect', () => {
      jaTentouRenovar = false;
    });

    async function renovarEReconectar() {
      if (jaTentouRenovar || fechadoPelaTela) return;
      jaTentouRenovar = true;
      try {
        await tentarRenovarToken();
        if (!fechadoPelaTela) socket.connect(); // a renovação é assíncrona: a tela pode ter saído nesse meio tempo
      } catch (erroRefresh) {
        // 401 = a sessão realmente morreu. Falha de rede não: aí fica sem socket e o Chat usa REST.
        if (erroRefresh.response?.status === 401) notificarLogout();
      }
    }

    socket.on('connect_error', (erro) => {
      const codigo = erro.data?.codigo;
      if (codigo === 'SESSAO_ENCERRADA') notificarLogout();
      else if (codigo === 'TOKEN_AUSENTE' || codigo === 'TOKEN_INVALIDO') renovarEReconectar();
    });

    socket.on('disconnect', (motivo) => {
      if (motivo === 'io server disconnect') renovarEReconectar();
    });

    return socket;
  },
};
