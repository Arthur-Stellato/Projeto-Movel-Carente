import { useCallback, useEffect, useState } from 'react';
import Card from 'react-bootstrap/Card';
import Button from 'react-bootstrap/Button';
import Badge from 'react-bootstrap/Badge';
import Alert from 'react-bootstrap/Alert';
import ListGroup from 'react-bootstrap/ListGroup';
import LoadingSpinner from '../common/LoadingSpinner';
import ConfirmModal from '../common/ConfirmModal';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { usuarioService } from '../../services/usuario.service';
import { mensagemDeErro } from '../../services/api';
import { formatarTempoRelativo } from '../../lib/formatadores';

// Lista os aparelhos confiáveis da conta (os que já confirmaram o código por e-mail)
// e deixa revogar qualquer um. Revogar derruba as sessões e o chat desse aparelho; ele
// só volta a entrar com um código novo. O aparelho em uso (`atual`) também pode ser
// revogado, mas só depois de uma confirmação em tela — ele sai da conta na hora.
export default function DispositivosCard() {
  const { logout } = useAuth();
  const { mostrar } = useToast();

  const [dispositivos, setDispositivos] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState('');
  const [alvo, setAlvo] = useState(null);
  const [revogando, setRevogando] = useState(false);

  const carregar = useCallback(async () => {
    try {
      setDispositivos(await usuarioService.listarDispositivos());
      setErro('');
    } catch (err) {
      setErro(mensagemDeErro(err));
    } finally {
      setCarregando(false);
    }
  }, []);

  useEffect(() => {
    carregar();
  }, [carregar]);

  async function revogar() {
    setRevogando(true);
    try {
      await usuarioService.revogarDispositivo(alvo.id);
      if (alvo.atual) {
        // O backend já derrubou a sessão deste aparelho; limpa o estado local (e o
        // cookie) — o ProtectedRoute leva pra tela de login.
        await logout();
        return;
      }
      setAlvo(null);
      mostrar('Dispositivo removido. Ele vai precisar de um novo código pra entrar.');
      await carregar();
    } catch (err) {
      setAlvo(null);
      mostrar(mensagemDeErro(err), 'erro');
    } finally {
      setRevogando(false);
    }
  }

  return (
    <Card>
      <Card.Body>
        <Card.Title as="h5">Dispositivos confiáveis</Card.Title>
        <p className="text-secondary small">
          Aparelhos que já confirmaram o código enviado por e-mail. Se algum não for seu, remova-o e troque sua senha.
        </p>

        {erro && <Alert variant="danger">{erro}</Alert>}
        {carregando ? (
          <LoadingSpinner rotulo="Carregando dispositivos..." />
        ) : (
          <ListGroup variant="flush">
            {dispositivos.map((d) => (
              <ListGroup.Item key={d.id} className="px-0 d-flex justify-content-between align-items-center gap-3">
                <div>
                  <div className="fw-semibold">
                    {d.nome}{' '}
                    {d.atual && <Badge bg="success">Este aparelho</Badge>}
                  </div>
                  <div className="small text-secondary">
                    Último acesso {formatarTempoRelativo(d.ultimoAcessoEm || d.confiavelEm)}
                    {d.ultimoIp && <> · IP {d.ultimoIp}</>}
                    {!d.sessaoAtiva && <> · sem sessão aberta</>}
                  </div>
                </div>
                <Button variant="outline-danger" size="sm" onClick={() => setAlvo(d)}>
                  Remover
                </Button>
              </ListGroup.Item>
            ))}
            {dispositivos.length === 0 && !erro && (
              <ListGroup.Item className="px-0 text-secondary">Nenhum dispositivo confiável.</ListGroup.Item>
            )}
          </ListGroup>
        )}
      </Card.Body>

      <ConfirmModal
        show={Boolean(alvo)}
        onHide={() => setAlvo(null)}
        onConfirm={revogar}
        carregando={revogando}
        titulo={alvo?.atual ? 'Remover este aparelho?' : 'Remover dispositivo?'}
        textoConfirmar={alvo?.atual ? 'Remover e sair' : 'Remover'}
        mensagem={
          alvo?.atual
            ? 'Este é o aparelho que você está usando agora. Se remover, você será desconectado na hora e vai precisar de um novo código por e-mail para entrar de novo aqui.'
            : `"${alvo?.nome}" será desconectado (inclusive do chat) e vai precisar de um novo código por e-mail para entrar de novo.`
        }
      />
    </Card>
  );
}
