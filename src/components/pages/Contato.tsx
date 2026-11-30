import React, { useState } from 'react';
import './Contato.css';
import api from '../../api/axios';
import { mensagemDeErro } from '../../utils/erros';

const Contato: React.FC = () => {
  const [nome, setNome] = useState('');
  const [email, setEmail] = useState('');
  const [assunto, setAssunto] = useState('');
  const [mensagem, setMensagem] = useState('');
  const [enviando, setEnviando] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setEnviando(true);
    try {
      const { data } = await api.post('/contact', { nome, email, assunto, mensagem });
      alert(data.message || 'Mensagem enviada com sucesso!');
      setNome('');
      setEmail('');
      setAssunto('');
      setMensagem('');
    } catch (error) {
      alert(mensagemDeErro(error, 'Erro ao enviar mensagem. Tente novamente.'));
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="contato-container">
      <main className="contato-content">
        <h1>Entre em Contato</h1>
        <p>
          Tem alguma dúvida, sugestão ou precisa de ajuda com um projeto?
          <br />Preencha o formulário abaixo e nossa equipe responderá em breve.
        </p>

        <form className="contato-form" onSubmit={handleSubmit}>
          <div>
            <label htmlFor="nome">Nome Completo</label>
            <input
              type="text"
              id="nome"
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              placeholder="Seu nome"
              required
            />
          </div>

          <div>
            <label htmlFor="email">E-mail Institucional</label>
            <input
              type="email"
              id="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="nome@unisanta.br"
              required
            />
          </div>

          <div>
            <label htmlFor="assunto">Assunto</label>
            <select
              id="assunto"
              value={assunto}
              onChange={(e) => setAssunto(e.target.value)}
              required
            >
              <option value="" disabled>
                Selecione um motivo...
              </option>
              <option value="duvida">Dúvida Geral</option>
              <option value="projeto">Ajuda com Projeto</option>
              <option value="equipamento">Problema em Equipamento</option>
              <option value="sugestao">Sugestão</option>
            </select>
          </div>

          <div>
            <label htmlFor="mensagem">Mensagem</label>
            <textarea
              id="mensagem"
              value={mensagem}
              onChange={(e) => setMensagem(e.target.value)}
              placeholder="Descreva como podemos te ajudar..."
              required
            />
          </div>

          <button type="submit" disabled={enviando}>
            {enviando ? 'Enviando...' : 'Enviar Mensagem'}
          </button>
        </form>
      </main>
    </div>
  );
};

export default Contato;
