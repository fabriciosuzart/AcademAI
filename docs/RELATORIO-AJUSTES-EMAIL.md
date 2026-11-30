# Ajustes no envio de e-mails — relatório

Data: 29/11/2026 · Escopo: (1) o e-mail do administrador passa a ser a conta que envia e recebe os e-mails do sistema, configurada só pelo painel, sem nada de SMTP no `.env`; (2) novo layout de todos os e-mails.

---

## 1. Diagnóstico da implementação anterior

**Onde os e-mails nascem.** Todo envio passa por `backend/notificacoes.js` (nodemailer):

- o transporte SMTP era criado uma vez, no boot, com `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` e `SMTP_FROM` do `backend/.env`;
- trocar a conta exigia editar o `.env` e reiniciar;
- sem `SMTP_HOST`, os e-mails só iam para o console (as notificações em tela continuavam);
- o layout era um `<div>` simples, sem versão em texto.

**Quatro coisas que se confundiam:**

1. **Conta de envio**: o login no servidor de e-mail (`SMTP_USER`/`SMTP_PASS`).
2. **Remetente**: o campo "De:" (`SMTP_FROM`). No Gmail, precisa ser a própria conta.
3. **E-mail cadastrado do administrador**: identidade de login no AcademAI. O admin semeado é fictício.
4. **Destinatários**: o e-mail cadastrado de quem é notificado. No contato, `CONTACT_EMAIL` ou `SMTP_USER`.

**Fluxos de e-mail (7):**

| # | Fluxo | Gatilho | Destinatário |
|---|---|---|---|
| 1 | Confirmação de solicitação | aluno cria reserva (tela ou chat) | solicitante |
| 2 | Solicitação de aprovação | mesma criação | admins + professores do escopo |
| 3 | Reserva aprovada | aprovação manual, ou reserva de professor/admin | solicitante |
| 4 | Reserva rejeitada | rejeição com motivo | solicitante |
| 5 | Reserva cancelada | usuário cancela | admins + professores do escopo |
| 6 | Recuperação de senha | `POST /api/reset-password` | dono da conta |
| 7 | Contato | formulário público | `CONTACT_EMAIL` ou conta de envio |

Não existem lembretes nem redefinição por link no sistema, então nada disso foi criado. Já existe um admin com e-mail válido no banco (id 5), então não foi preciso criar usuário.

## 2. Alternativas avaliadas

| Alternativa | Avaliação |
|---|---|
| Criar outro admin com e-mail válido | ✗ Desnecessário: basta trocar o e-mail do admin atual por um real. |
| Remetente configurável, credenciais no `.env` (1ª versão) | ✗ Continuava exigindo SMTP no `.env`, e o Gmail troca remetentes que não sejam a própria conta. |
| Conta de envio separada, digitada no painel (2ª versão) | ✗ Funciona, mas cria um "terceiro e-mail" além do admin e dos usuários. |
| **E-mail do admin = conta que envia e recebe (escolhida)** | ✓ Um e-mail só: o admin troca o próprio e-mail por um real e informa a senha de app dele. É o mesmo endereço que já recebe as notificações de admin. Nada no `.env`. |

## 3. Solução escolhida e justificativa

**O e-mail cadastrado do administrador é a conta do sistema: os e-mails saem dele, e ele recebe as notificações de administrador e o formulário de contato.**

- **Um campo obrigatório:** a **senha de app** do e-mail do admin (Perfil → Configurações → E-mail de envio). O remetente é a própria conta, o que evita o Gmail trocar o "De:".
- **Trocar o e-mail do admin:** em Configurações → Dados pessoais.
  - Administradores podem usar **qualquer e-mail real** (Gmail, institucional…). Alunos e professores continuam presos ao domínio institucional (RF01).
  - A conta de envio acompanha a troca: passa a usar o novo e-mail e pede a senha de app dele, porque a anterior era de outra conta.
  - O login do admin passa a ser o novo e-mail.
- **Admin dono da conta** rebaixado de perfil ou anonimizado → o envio é desligado (avisado no painel). Se houver dois admins, quem salvar a senha passa a ser a conta de envio, e o painel do outro avisa de quem é a conta atual.
- **E-mail fictício (`@academai.com`):** o painel avisa para trocá-lo antes de ativar o envio.
- **Servidor descoberto sozinho** (`detectarServidor`):
  - pelo domínio: Gmail, Yahoo, iCloud e Zoho;
  - pelo registro MX do domínio: contas institucionais no Google Workspace → `smtp.gmail.com`; no Microsoft 365 → `smtp.office365.com`;
  - sem rede ou provedor desconhecido: o painel abre "Configuração avançada" para preencher servidor e porta.
- **Contas Outlook/Hotmail/Live pessoais são recusadas com explicação:** a Microsoft não aceita mais senha (nem senha de app) no SMTP dessas contas, só OAuth. Para Microsoft 365 institucional, o painel avisa que o login por senha no SMTP é desligado por padrão a partir do fim de dezembro de 2026.
- **Testa antes de salvar:** "Salvar e conectar" faz conexão + login.
  - Senha errada → **não salva** e explica.
  - Sem rede → salva e avisa que será usada quando houver conexão (requisito offline).
- **Senha protegida:**
  - gravada cifrada (AES-256-GCM) em `backend/config-email.json`;
  - a chave é aleatória e fica em `backend/.email-key` (criada sozinha, permissão 600, fora do git — mesmo padrão do `.jwt-secret`);
  - a API nunca devolve a senha (só "senha definida: sim/não") e ela não aparece em log nem na auditoria (registra "senha=alterada").
- **Aplicação imediata:** o transporte SMTP é recriado quando a configuração muda, sem reiniciar. A configuração persiste entre reinícios.
- **Compatibilidade:** se o painel não tiver conta, as variáveis `SMTP_*` antigas do `.env` continuam valendo. Depois de cadastrar a conta no painel, elas podem ser apagadas.
- **Acesso:** todas as rotas exigem login + perfil ADMIN. Alterações e testes vão para a auditoria (`EMAIL_CONFIG_ALTERADA`, `EMAIL_TESTE`).
- **Sem conta nenhuma:** comportamento offline de antes (e-mails no console, notificações em tela normais).

**Layout:** template-base único (`backend/email-template.js`) aplicado dentro de `enviarEmail`; todos os fluxos usam o mesmo, sem duplicação.

## 4. Arquivos criados e modificados

**Criados**

| Arquivo | Conteúdo |
|---|---|
| `backend/config-email.js` | conta de envio (e-mail do admin + id do admin): validação, detecção do servidor (domínio/MX), cifra da senha, sincronização com o e-mail do admin, gravação/carga, conexão efetiva (painel → `.env` antigo → nenhuma), resumo sem credenciais, avisos |
| `backend/email-template.js` | template HTML (tabelas, estilos inline, MSO para Outlook, media query para celular, sem recursos externos) + texto simples + variantes de status |
| `backend/tests/email.test.js` | 39 testes de unidade (conta/cifra/detecção/sincronização com o admin, template, envio com transporte falso) |
| `backend/scripts/gerar-previa-emails.js` | gera as prévias com dados fictícios, sem banco e sem SMTP |
| `docs/emails-preview/` | `index.html` (galeria computador/celular) + `.html`/`.txt` de cada tipo |
| `docs/RELATORIO-AJUSTES-EMAIL.md` | este relatório |

**Modificados**

| Arquivo | Alteração |
|---|---|
| `backend/notificacoes.js` | transporte montado a partir da conta que vale agora e recriado quando ela muda; `enviarEmail` passa pelo template (HTML + texto); novos `enviarEmailDetalhado`, `verificarSmtp`, `verificarOpcoes`, `descreverFalhaSmtp`, `detalhesDaReserva`; timeouts curtos. `notificar` aceita um 6º parâmetro opcional, só de apresentação. Assuntos, destinatários e texto das notificações não mudaram. |
| `backend/reservas.js` | quadro de detalhes nos e-mails de criação de reserva; `notificarAvaliadores` repassa os detalhes |
| `backend/server.js` | rotas `GET/PUT /api/config/email`, `DELETE /api/config/email/conta` e `POST /api/config/email/teste` (todas ADMIN; o teste vai para o próprio admin por padrão). A conta de envio é sempre o e-mail do admin logado e é sincronizada ao subir o servidor e após alterar ou anonimizar usuários. Admin pode trocar o e-mail para qualquer endereço real. Detalhes nos e-mails de aprovação, rejeição e cancelamento; apresentação dos e-mails de senha e contato. O contato vai para `CONTACT_EMAIL` → e-mail do admin → `SMTP_USER`. |
| `backend/auditoria.js` | ações `EMAIL_CONFIG_ALTERADA` e `EMAIL_TESTE` |
| `backend/.gitignore` | ignora `config-email.json` e `.email-key` |
| `backend/scripts/backup.js` | inclui `config-email.json` na cópia diária (a chave fica de fora de propósito) |
| `backend/tests/api.test.js` | 3 testes de API, só de leitura (permissão, ausência de senha na resposta, conta ≠ e-mail do admin recusada, validação) |
| `src/components/pages/Perfil.tsx` | cartão **E-mail de envio**: situação da conexão, conta (= e-mail do admin) e provedor detectado, avisos, senha de app (só escrita), nome, configuração avançada, "Salvar e conectar", "Desligar envio", "Enviar teste" (pré-preenchido com o e-mail do admin). O cartão se atualiza quando o admin troca o e-mail em Dados pessoais. |
| `src/types/api.ts` | tipos `ConfigEmail` e `ServidorSugerido` |

Os finais de linha (CRLF) dos arquivos originais foram preservados.

## 5. Banco de dados e `.env`

- **Banco:** nenhuma alteração.
- **`.env`:** nenhuma variável de e-mail é necessária. As `SMTP_*` existentes continuam funcionando enquanto não houver conta no painel e podem ser apagadas depois. Nada foi alterado no `.env` da máquina.
- **Arquivos novos gerados em execução (fora do git):** `backend/config-email.json` e `backend/.email-key`.

## 6. Templates atualizados

| Fluxo | Selo | Título | Detalhes | Botão |
|---|---|---|---|---|
| Confirmação de solicitação | Pendente (âmbar) | Solicitação de reserva recebida | equipamento, data, horário | Ver minhas reservas |
| Solicitação de aprovação | Pendente (âmbar) | Nova reserva aguardando aprovação | solicitante, equipamento, data, horário, justificativa | Analisar solicitação |
| Reserva aprovada (manual e automática) | Aprovada (verde) | Reserva aprovada | equipamento, data, horário | Ver minhas reservas |
| Reserva rejeitada | Rejeitada (vermelho) | Reserva rejeitada | + motivo | Ver minhas reservas |
| Reserva cancelada | Cancelada (cinza) | Reserva cancelada | solicitante, equipamento, data, horário | Abrir o painel |
| Recuperação de senha | Segurança (índigo) | Recuperação de senha | senha temporária em destaque | Entrar no AcademAI |
| Contato | Aviso (azul) | Nova mensagem de contato | corpo original | Responder a {nome} |
| E-mail de teste (painel) | Aviso (azul) | E-mail de teste | remetente, servidor, horário | Acessar o AcademAI |

Comum a todos: cabeçalho com a marca Academ**AI**, faixa sky → índigo (cores de `src/index.css`), selo de status, saudação, mensagem original, quadro de detalhes, botão com link alternativo, rodapé institucional, *preheader* e versão em texto.

## 7. Prévia visual

Abra `docs/emails-preview/index.html`: cada tipo aparece em 640 px e 375 px, com a versão em texto. Para regenerar: `node scripts/gerar-previa-emails.js` dentro de `backend/`.

## 8. Resultados dos testes

Ambiente isolado, com cópia do banco, `.env` **sem nenhuma variável SMTP** e um servidor de e-mail local de teste com STARTTLS e login real (`127.0.0.1:2587`). Nenhum e-mail foi para destinatários reais.

| Verificação | Resultado |
|---|---|
| Suíte Jest existente | 74/74 (sem regressão) |
| Novos testes de unidade | 39/39 |
| API contra o servidor rodando (8 existentes + 3 novos) | 11/11 |
| ESLint backend; ESLint + `tsc -b` frontend | sem erros nem avisos |
| Sistema sem nada de SMTP no `.env` | ✓ sobe em modo offline; trocar o e-mail do admin e informar a senha de app bastou para os e-mails saírem |
| E-mail fictício do admin | ✓ painel avisa para trocá-lo; envio desligado até lá |
| Admin troca o próprio e-mail para Gmail | ✓ aceito; aluno tentando o mesmo continua barrado pelo domínio institucional |
| Tentar usar conta diferente do e-mail do admin | ✓ 400 com explicação |
| Admin troca o e-mail de novo | ✓ conta de envio passa a ser o novo e-mail, senha antiga apagada, envio pausado até a nova senha |
| Notificações de admin, contato e teste | ✓ saíram **de** e chegaram **no** e-mail do admin |
| Detecção do servidor | ✓ Gmail e Yahoo pelo domínio; Hotmail recusado com explicação; domínio institucional sem rede cai para preenchimento manual. O MX (Google/Microsoft) foi testado em unidade com respostas simuladas. |
| Senha de app errada | ✓ 400 "Não salvei: o servidor recusou o login…"; nenhum arquivo gravado |
| Senha certa (com espaços, como o Google mostra) | ✓ salva, conectada e registrada a hora da conexão |
| Senha nunca exposta | ✓ ausente da resposta da API, dos logs do servidor e do JSON (só cifrada) |
| Aluno/professor | ✓ 403 em ler, salvar, detectar e testar |
| Fluxos (reserva, aprovação, senha, contato, teste) | ✓ todos saíram com `From: AcademAI · Laboratório Maker <conta do painel>`, HTML + texto |
| Reinício do servidor | ✓ conta mantida e senha decifrada; envio funcionando |
| Servidor de e-mail fora do ar | ✓ teste responde em ~10 ms com erro de conexão; reserva criada (201) e notificação em tela gravada; troca de conta salva com aviso |
| Desligar envio | ✓ volta ao modo offline; teste responde 503 |
| Tela do admin (navegador) | ✓ aviso do e-mail fictício → troca em Dados pessoais → cartão atualizado com Gmail detectado → "Conectado" → teste recebido no e-mail do admin |
| Renderização 640/375 px, escape de conteúdo, sem recursos externos | ✓ |

## 9. Como configurar e usar

1. **Escolha o e-mail do laboratório** (recomendado: uma conta Gmail do laboratório) e crie a **senha de app** dele: Conta Google → Segurança → ativar *Verificação em duas etapas* → *Senhas de app* → gerar (16 letras).
2. O admin já é `tcc2026eng@gmail.com`: o seed cria o administrador com esse e-mail em instalações novas e corrige bancos antigos que ainda tenham `admin@academai.com` (`npx prisma db seed` em `backend/`). Para usar outro e-mail, troque-o em **Perfil → Configurações → Dados pessoais** (e no `EMAIL_ADMIN` de `prisma/seed-cadastros.js`, para valer nas próximas instalações). O login do admin é esse e-mail.
3. No cartão **E-mail de envio**, confira a "Conta de envio" (o e-mail novo e o provedor detectado), cole a **senha de app** e clique em **Salvar e conectar**. O status muda para "● Conectado".
4. **Enviar teste** já vem preenchido com o seu e-mail: confira a caixa de entrada (e o spam).
5. E-mail institucional não reconhecido: abra **Configuração avançada** e preencha servidor, porta e segurança informados pelo TI.
6. Trocou o e-mail do admin de novo? Volte ao cartão e informe a senha de app do novo e-mail. **Desligar envio** apaga a senha e volta ao modo offline.

## 10. Limitações e pontos de atenção

- **Regra de cadastro ajustada:** administradores podem ter e-mail fora do domínio institucional (é a conta do sistema). Alunos e professores continuam com a regra do RF01. O e-mail do admin também passa a ser o login dele.
- **Um e-mail para tudo:** as respostas que as pessoas derem aos e-mails do sistema chegam na caixa do admin. O rodapé dos e-mails pede para não responder.

- **Outlook/Hotmail pessoal não funciona** (só OAuth, desde 2024). **Microsoft 365 institucional** funciona só se o TI liberar "SMTP autenticado", e a Microsoft desliga isso por padrão no fim de dezembro de 2026. Recomendado: uma conta Gmail/Google Workspace do laboratório.
- **Chave da senha:** se `backend/.email-key` for apagado ou o projeto for copiado para outra máquina sem ele, a senha salva não abre. O painel avisa e basta digitá-la de novo. O backup copia a configuração, mas não a chave, de propósito.
- **Detecção pelo MX precisa de internet.** Sem rede, os provedores conhecidos são detectados pelo domínio; os outros precisam de preenchimento manual.
- **Envio síncrono (como antes):** as rotas aguardam o envio. Com a rede "engolindo" pacotes, cada e-mail pode atrasar até ~10 s. Antes eram até 2 min.
- **Clientes reais:** o layout foi conferido no Chrome em 640 e 375 px. Recomenda-se um envio de teste para Gmail e Outlook. No Outlook desktop, cantos arredondados e o gradiente viram cor sólida (esperado).
- **Ambiente de teste:** o motor nativo do Prisma não pôde ser baixado no ambiente de verificação; os testes de integração usaram, só lá, um adaptador SQLite equivalente. Vale rodar `npm test` e `npm run test:api` na máquina do projeto.
