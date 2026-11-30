import React, { useState, useEffect } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { Mail, Lock, KeyRound, Sparkles, ArrowLeft, AlertTriangle } from 'lucide-react';
import CampoSenha from '../CampoSenha';
import './Login.css';
import api from '../../api/axios';
import { API_URL } from '../../api/config';
import { mensagemDeErro } from '../../utils/erros';
import { setAccessToken } from '../../api/session';
import { useAuth } from '../../context/useAuth';
import type { RespostaLogin } from '../../types/api';
import { erroDeSenha } from '../../utils/senha';
import { formatarEmailFalado } from '../../utils/emailFalado';

const Login: React.FC = () => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isRecovering, setIsRecovering] = useState(false);

  const [showChangePasswordModal, setShowChangePasswordModal] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const [voiceStatus, setVoiceStatus] = useState('');

  const navigate = useNavigate();
  const location = useLocation();
  const { login, logout } = useAuth();

  // Removido: speak() local para evitar conflitos de TTS com o VoiceNavigator

  // === ESCUTA EVENTOS DO VoiceNavigator (tecla M) ===
  useEffect(() => {
    const handleVoiceFill = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const { field, text, onFormatted } = detail;

      if (field === 'email') {
        // E-mail ditado → endereço (regras e testes em utils/emailFalado.ts)
        const formatted = formatarEmailFalado(text);
        console.log('Texto bruto do Whisper:', text);
        console.log('E-mail formatado:', formatted);
        setEmail(formatted);
        setVoiceStatus(`E-mail: ${formatted}`);
        if (onFormatted) onFormatted(formatted);
      } else if (field === 'password') {
        const cleanPwd = text.replace(/\s+/g, '');
        setPassword(cleanPwd);
        setVoiceStatus('Senha preenchida');
        if (onFormatted) onFormatted(cleanPwd);
      }
      setTimeout(() => setVoiceStatus(''), 5000);
    };

    window.addEventListener('voice-fill-field', handleVoiceFill);
    return () => window.removeEventListener('voice-fill-field', handleVoiceFill);
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      // Pelo api (axios) para o navegador guardar o cookie do refresh token.
      const { data } = await api.post<RespostaLogin>('/login', { email, password });
      if (data.auth) {
        setAccessToken(data.token);
        login(data);
        localStorage.removeItem('token');
        localStorage.removeItem('refreshToken');
        // login() já grava id, nome e perfil; e-mail e R.A. ficam só na memória (RNF26).

        if (data.isTempPassword === 1) {
          setShowChangePasswordModal(true);
        } else {
          window.dispatchEvent(new CustomEvent('voice-speak', { detail: { text: `Bem-vindo, ${data.name}!` } }));
          alert('Bem-vindo, ' + data.name + '!');
          
          // 'agendamento' e um caso legado sem barra inicial e carrega o
          // equipmentId no state; os demais 'from' sao caminhos ("/perfil").
          const locationState = location.state as { from?: string; equipmentId?: number | string } | null;
          if (locationState?.from === 'agendamento') {
             navigate('/agendamento', { state: locationState });
          } else if (locationState?.from) {
             navigate(locationState.from);
          } else {
             navigate('/');
          }
        }
      }
    } catch (error) {
      // Credenciais erradas, conta bloqueada (429) ou servidor fora do ar.
      const message = mensagemDeErro(error, 'Erro de conexão com o servidor.');
      window.dispatchEvent(new CustomEvent('voice-speak', { detail: { text: message } }));
      alert('Erro: ' + message);
    }
  };

  const handleChangePassword = async () => {
    if (newPassword !== confirmPassword) return alert("As senhas não coincidem.");
    const erroSenha = erroDeSenha(newPassword); // RF07: mesma política do cadastro (RF01)
    if (erroSenha) return alert(erroSenha);

    try {
      // O login (mesmo com senha temporaria) ja gravou o token; api o injeta.
      // O backend identifica o usuario pelo token — nao mandamos id no corpo.
      await api.post('/change-password', { currentPassword: password, newPassword });
      await logout();
      alert("Senha atualizada com sucesso! Faça login novamente.");
      setShowChangePasswordModal(false);
      navigate('/login');
    } catch (error) {
      alert("Erro: " + mensagemDeErro(error, "falha ao atualizar senha."));
    }
  };

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch(`${API_URL}/api/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
      });
      const d = await res.json();
      if (res.ok) { alert(d.message); setIsRecovering(false); }
      else alert(d.error);
    } catch { alert("Erro de conexão"); }
  };

  return (
    <div className="login-page">
      <div className="login-card">

        {/* Formulário de Login */}
        <div className="login-content">

          {/* Barra de status de voz */}
          {voiceStatus && (
            <div className="voice-login-status">{voiceStatus}</div>
          )}

          {!isRecovering ? (
            <>
              <h1 className="login-title">Acessar Conta</h1>
              <p className="subtitle">Gerencie seus projetos e agendamentos.</p>
              <form className="login-form" onSubmit={handleLogin} aria-label="Formulário de login">
                <div className="login-field">
                  <label htmlFor="login-email">E-mail Institucional</label>
                  <div className="input-wrapper">
                    <span className="input-icon"><Mail size={18} aria-hidden="true" /></span>
                    <input
                      id="login-email"
                      type="email"
                      autoComplete="username"
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      placeholder="seu.nome@unisanta.br"
                      required
                      aria-required="true"
                      aria-label="Digite seu e-mail institucional"
                    />
                  </div>
                </div>
                <div className="login-field">
                  <label htmlFor="login-password">Senha</label>
                  <div className="input-wrapper">
                    <span className="input-icon"><Lock size={18} aria-hidden="true" /></span>
                    <CampoSenha
                      id="login-password"
                      autoComplete="current-password"
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      placeholder="Sua senha"
                      required
                      aria-required="true"
                      aria-label="Digite sua senha"
                    />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
                    <button type="button" className="forgot-password-link" onClick={() => setIsRecovering(true)} aria-label="Recuperar senha esquecida">
                      Esqueceu a senha?
                    </button>
                  </div>
                </div>
                <button type="submit" className="login-button" aria-label="Botão para entrar na conta">
                  <Sparkles size={18} aria-hidden="true" /> Entrar
                </button>
                <p className="login-footer-text">
                  Não tem cadastro? <Link to="/cadastro" className="signup-link" aria-label="Link para a página de cadastro">Criar conta</Link>
                </p>
              </form>
            </>
          ) : (
            <>
              <h1 className="login-title">Recuperação</h1>
              <p className="subtitle">Informe seu e-mail para receber uma senha temporária.</p>
              <form className="login-form" onSubmit={handleRecover} aria-label="Formulário de recuperação de senha">
                <div className="login-field">
                  <label htmlFor="recover-email">E-mail</label>
                  <div className="input-wrapper">
                    <span className="input-icon"><Mail size={18} aria-hidden="true" /></span>
                    <input
                      id="recover-email"
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      placeholder="seu.nome@unisanta.br"
                      required
                      aria-required="true"
                      aria-label="Digite seu e-mail para recuperar a senha"
                    />
                  </div>
                </div>
                <button type="submit" className="login-button" aria-label="Botão para enviar e-mail de recuperação">
                  <Sparkles size={18} aria-hidden="true" /> Enviar E-mail
                </button>
                <button type="button" className="back-login-btn" onClick={() => setIsRecovering(false)} aria-label="Cancelar recuperação e voltar ao login">
                  <ArrowLeft size={16} aria-hidden="true" /> Voltar ao Login
                </button>
              </form>
            </>
          )}
        </div>

      </div>

      {/* Modal de Troca Obrigatória */}
      {showChangePasswordModal && (
        <div className="password-modal-overlay">
          <div className="password-modal">
            <h2><AlertTriangle size={22} aria-hidden="true" /> Nova Senha</h2>
            <p>Você acessou com uma senha temporária. Defina sua nova senha definitiva abaixo:</p>

            <div className="login-field" style={{ marginBottom: '15px' }}>
              <label htmlFor="new-password">Nova Senha</label>
              <div className="input-wrapper">
                <span className="input-icon"><Lock size={18} aria-hidden="true" /></span>
                <CampoSenha id="new-password" autoComplete="new-password" value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder="Mínimo 6 caracteres" aria-label="Digite a nova senha definitiva" />
              </div>
            </div>
            <div className="login-field" style={{ marginBottom: '25px' }}>
              <label htmlFor="confirm-password">Confirmar Nova Senha</label>
              <div className="input-wrapper">
                <span className="input-icon"><KeyRound size={18} aria-hidden="true" /></span>
                <CampoSenha id="confirm-password" autoComplete="new-password" value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} placeholder="Digite novamente" aria-label="Confirme a nova senha definitiva" />
              </div>
            </div>

            <button onClick={handleChangePassword} className="login-button" style={{ background: 'linear-gradient(135deg, #10b981, #059669)' }} aria-label="Salvar nova senha e entrar no sistema">
              Salvar e Entrar no Sistema
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default Login;