import React, { useState, useEffect, useRef } from "react";
import axios from "axios";
import api from "../../api/axios";
import { useAuth } from "../../context/useAuth";
import { Check, Circle, User, Pencil, Power, KeyRound, Trash2, Download, UserX } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import "./Perfil.css";
import { STATUS, OPCOES_STATUS, classeStatus, ehManutencao, rotuloStatus } from "../../utils/status";
import { agruparPorModelo } from "../../utils/equipamentos";
import { formatarIntervalo } from "../../utils/horarios";
import AppointmentDetailsModal from "../perfil/AppointmentDetailsModal";
import EditUserModal from "../perfil/EditUserModal";
import EditEquipmentModal from "../perfil/EditEquipmentModal";
import CampoSenha from "../CampoSenha";
import { API_URL, urlDoArquivo } from '../../api/config';
import { mensagemDeErro } from '../../utils/erros';
import type {
  Bloqueio, LogAuditoria, ReservaComRelacoes, ReservaHistorico, ResumoRelatorio, VisaoGeral, RespostaSessao,
  ConfigEmail,
} from '../../types/api';
import { escolherVoz, rotuloDaVoz } from '../../utils/voz';
import { erroDeSenha } from '../../utils/senha';
import { getAccessToken } from '../../api/session';
import { buscarRegras, REGRAS_PADRAO, type RegrasReserva } from '../../utils/regras';

const trainingModules = [
  "Impressora 3D Finder",
  "Impressora 3D Bambu LAB",
  "Cortadora a Laser",
  "Prototipadora",
];

const parseEquipmentDescription = (desc: string | null | undefined) => {
  if (!desc) return { specs: "", description: "", requiresTraining: false };
  try {
    const parsed = JSON.parse(desc);
    if (parsed && typeof parsed === "object") {
      return {
        specs: parsed.specs || "",
        description: parsed.description || "",
        requiresTraining: !!parsed.requiresTraining,
      };
    }
  } catch {
    // Fallback para formato anterior
  }
  // Lógica de fallback
  const hasTraining =
    desc.toLowerCase().includes("treino") ||
    desc.toLowerCase().includes("obrigatório");
  const cleanDesc = desc.replace(/\n?TREINO OBRIGATÓRIO/gi, "").trim();
  return {
    specs: "",
    description: cleanDesc,
    requiresTraining: hasTraining,
  };
};

interface AdminUser {
  id: string;
  name: string;
  email: string;
  ra?: string | null;
  role?: string;
  trainings?: string;
  isActive?: boolean;
  /** RN02: modelos que o professor pode aprovar ("" = todos). */
  escopoAprovacao?: string;
}

type NivelAcesso = "todos" | "professores" | "administradores";

interface DocumentoIA {
  nome: string;
  /** Nome enviado pelo administrador (RN11). */
  original?: string;
  versao?: number;
  /** Quem pode ler o documento no RAG (RN12). */
  acesso?: NivelAcesso;
  tamanho: number;
  modificadoEm: string;
  blocos: number;
}

const ROTULOS_ACESSO: Record<NivelAcesso, string> = {
  todos: "Todos os usuários",
  professores: "Professores e administradores",
  administradores: "Somente administradores",
};

// Envio de e-mails: o servidor vem do que está salvo ou da sugestão para o e-mail do admin.
const formularioEmail = (dados: ConfigEmail) => {
  const usarSalvo = dados.contaEhSua && dados.config.servidor;
  return {
    senha: "",
    remetenteNome: dados.config.remetenteNome,
    servidor: usarSalvo ? dados.config.servidor : dados.sugestao?.servidor || "",
    porta: String((usarSalvo ? dados.config.porta : dados.sugestao?.porta) || ""),
    seguranca: (usarSalvo ? dados.config.seguranca : dados.sugestao?.seguranca) || "",
    urlSistema: dados.config.urlSistema,
  };
};

/** Campos do formulário de regras de reserva (RF08/RF15), com rótulo e unidade. */
const CAMPOS_REGRAS: { chave: keyof RegrasReserva; rotulo: string; unidade: string }[] = [
  { chave: "antecedenciaMinimaMinutos", rotulo: "Antecedência mínima para reservar", unidade: "min" },
  { chave: "duracaoMinimaMinutos", rotulo: "Duração mínima", unidade: "min" },
  { chave: "duracaoMaximaMinutos", rotulo: "Duração máxima", unidade: "min" },
  { chave: "limiteReservasAtivas", rotulo: "Reservas ativas por estudante", unidade: "reservas" },
  { chave: "antecedenciaCancelamentoHoras", rotulo: "Antecedência mínima para cancelar", unidade: "h" },
];

/** Baixa um JSON como arquivo, sem sair da página. */
const baixarJson = (dados: unknown, nomeArquivo: string) => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(dados, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = nomeArquivo;
  a.click();
  URL.revokeObjectURL(url);
};

interface EquipmentItem {
  id: string | number;
  name: string;
  description?: string | null;
  imagePath?: string | null;
  status: string;
  quantity?: number;
  items?: EquipmentItem[];
}

type AbaPerfil =
  | "agendamentos"
  | "overview"
  | "usuarios"
  | "equipamentos"
  | "treinamento"
  | "relatorios"
  | "configuracoes";

const Perfil: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { logout, login, user: usuarioSessao } = useAuth();
  // Estado para guardar os dados do usuário
  const [userData, setUserData] = useState({ name: "", email: "", ra: "" });
  // Formulário de Configurações → Dados pessoais (o próprio usuário edita nome e e-mail).
  const [meuNome, setMeuNome] = useState("");
  const [meuEmail, setMeuEmail] = useState("");
  const [salvandoDados, setSalvandoDados] = useState(false);
  useEffect(() => {
    setMeuNome(userData.name);
    setMeuEmail(userData.email === "Não informado" ? "" : userData.email);
  }, [userData.name, userData.email]);
  const [userRole, setUserRole] = useState("ALUNO");

  // Estado para guardar o histórico de agendamentos
  const [appointments, setAppointments] = useState<ReservaHistorico[]>([]);
  const [viewAllAppointments, setViewAllAppointments] = useState(false);

  // Estatísticas dinâmicas do semestre (RF17 / #14)
  const [semesterStats, setSemesterStats] = useState({
    semesterHours: 0,
    projectCount: 0,
    completedTrainings: ''
  });
  const [loadingStats, setLoadingStats] = useState(false);
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>([]);
  const [equipmentItems, setEquipmentItems] = useState<EquipmentItem[]>([]);
  const [activeTab, setActiveTab] = useState<AbaPerfil>("agendamentos");
  // Papel escolhido no seletor, ainda nao salvo, indexado pelo id do usuario.
  const [userRoleEdit, setUserRoleEdit] = useState<Record<string, string>>({});

  // Telas que vieram do painel /admin, aposentado: toda a administracao do
  // laboratorio passa a viver aqui, numa tela so.
  const [overviewData, setOverviewData] = useState<VisaoGeral | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [pendingReservations, setPendingReservations] = useState<ReservaComRelacoes[]>([]);
  // RF30 — logs e relatorios basicos do painel admin.
  const [reportSummary, setReportSummary] = useState<ResumoRelatorio | null>(null);
  const [auditLogs, setAuditLogs] = useState<LogAuditoria[]>([]);
  const [loadingRelatorios, setLoadingRelatorios] = useState(false);
  const [loadingRes, setLoadingRes] = useState(false);
  const [calendarAppointments, setCalendarAppointments] = useState<ReservaHistorico[]>([]);
  const [loadingCalendar, setLoadingCalendar] = useState(false);
  const [calendarWeekOffset, setCalendarWeekOffset] = useState(0);

  // Treinamento da IA (RAG). Veio do painel admin, onde a tela era cega: subia
  // o arquivo e nunca mais se sabia o que a assistente tinha lido.
  const [file, setFile] = useState<File | null>(null);
  const [acessoUpload, setAcessoUpload] = useState<NivelAcesso>("todos");
  // RF08 — regras de reserva editadas pelo administrador
  const [regrasForm, setRegrasForm] = useState<RegrasReserva>(REGRAS_PADRAO);
  const [salvandoRegras, setSalvandoRegras] = useState(false);
  // Envio de e-mails (só ADMIN): a conta é o e-mail do próprio admin; ele informa a senha de app.
  const [configEmail, setConfigEmail] = useState<ConfigEmail | null>(null);
  const [emailForm, setEmailForm] = useState({ senha: "", remetenteNome: "", servidor: "", porta: "", seguranca: "", urlSistema: "" });
  const [mostrarAvancado, setMostrarAvancado] = useState(false);
  const [salvandoEmail, setSalvandoEmail] = useState(false);
  const [emailTeste, setEmailTeste] = useState("");
  const [testandoEmail, setTestandoEmail] = useState(false);
  // Enquanto o admin não digita outro, o teste vai para o próprio e-mail dele.
  const emailTesteEditado = useRef(false);
  const [msgEmail, setMsgEmail] = useState<{ tipo: "success" | "error" | "info"; texto: string } | null>(null);
  const [loadingAI, setLoadingAI] = useState(false);
  const [messageAI, setMessageAI] = useState("");
  const [msgTypeAI, setMsgTypeAI] = useState<"success" | "error" | "info">("info");
  const [documentos, setDocumentos] = useState<DocumentoIA[]>([]);
  const [totalVetores, setTotalVetores] = useState(0);
  const [loadingDocs, setLoadingDocs] = useState(false);

  // Estado das Vozes (Jarvis Mode)
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState<string>(localStorage.getItem('preferredVoiceURI') || '');

  useEffect(() => {
    const loadVoices = () => {
      setVoices(window.speechSynthesis.getVoices());
    };
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
  }, []);

  const handleVoiceChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const uri = e.target.value;
    setSelectedVoiceURI(uri);
    localStorage.setItem('preferredVoiceURI', uri);
  };
  const [appointmentFilter, setAppointmentFilter] = useState<
    "todos" | "aprovado" | "pendente" | "concluido" | "cancelado"
  >("todos");
  const [userSearch, setUserSearch] = useState("");
  const [searchFilter, setSearchFilter] = useState<
    "todos" | "nome" | "email" | "ra"
  >("todos");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [editingUser, setEditingUser] = useState<AdminUser | null>(null);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [pauseModalGroup, setPauseModalGroup] = useState<EquipmentItem | null>(
    null,
  );
  const [editName, setEditName] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editRa, setEditRa] = useState("");
  const [editTrainings, setEditTrainings] = useState<string[]>([]);
  const [editEscopo, setEditEscopo] = useState<string[]>([]);

  // Estados para edição de equipamentos
  const [editingEquipment, setEditingEquipment] = useState<EquipmentItem | null>(null);
  const [isEditEquipmentModalOpen, setIsEditEquipmentModalOpen] =
    useState(false);
  const [editEquipmentName, setEditEquipmentName] = useState("");
  const [editEquipmentSpecs, setEditEquipmentSpecs] = useState("");
  const [editEquipmentDescription, setEditEquipmentDescription] = useState("");
  const [editEquipmentQuantity, setEditEquipmentQuantity] = useState(1);
  const [editEquipmentStatus, setEditEquipmentStatus] = useState<string>(STATUS.DISPONIVEL);
  const [editEquipmentRequiresTraining, setEditEquipmentRequiresTraining] =
    useState(false);

  // Estados para adição de equipamentos
  const [isAddEquipmentModalOpen, setIsAddEquipmentModalOpen] = useState(false);
  const [addEquipmentName, setAddEquipmentName] = useState("");
  const [addEquipmentSpecs, setAddEquipmentSpecs] = useState("");
  const [addEquipmentDescription, setAddEquipmentDescription] = useState("");
  const [addEquipmentQuantity, setAddEquipmentQuantity] = useState(1);
  const [addEquipmentStatus, setAddEquipmentStatus] = useState<string>(STATUS.DISPONIVEL);
  const [addEquipmentRequiresTraining, setAddEquipmentRequiresTraining] =
    useState(false);
  const [addEquipmentImageFile, setAddEquipmentImageFile] =
    useState<File | null>(null);
  const [addEquipmentImagePreview, setAddEquipmentImagePreview] = useState<
    string | null
  >(null);

  // Estado para visualização de detalhes de agendamento
  const [selectedAppointment, setSelectedAppointment] = useState<ReservaHistorico | null>(null);

  // Estados para gerenciar bloqueios de datas
  const [blockedDates, setBlockedDates] = useState<Bloqueio[]>([]);
  const [blockDateStr, setBlockDateStr] = useState("");

  const [blockReason, setBlockReason] = useState("");
  const [blockEquipmentId, setBlockEquipmentId] = useState("");

  const openEditUser = (user: AdminUser) => {
    setEditingUser(user);
    setEditName(user.name);
    setEditEmail(user.email);
    setEditRa(user.ra || "");
    setEditTrainings(user.trainings ? user.trainings.split(",") : []);
    setEditEscopo(
      (user.escopoAprovacao || "").split(",").map((m) => m.trim()).filter(Boolean),
    );
    setIsEditModalOpen(true);
  };

  const closeEditModal = () => {
    setIsEditModalOpen(false);
    setEditingUser(null);
  };

  const handleEditUserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;

    try {
      const res = await api.put(`/users/${editingUser.id}`, {
        name: editName,
        email: editEmail,
        ra: editRa,
        trainings: editTrainings.join(","),
        // RN02: só faz sentido para professor; vazio = todos os equipamentos.
        ...(editingUser.role === "PROFESSOR" ? { escopoAprovacao: editEscopo } : {}),
      });
      if (res.status === 200) {
        await fetchAdminUsers();
        closeEditModal();
        alert("Usuário atualizado com sucesso.");
      }
    } catch (error) {
      console.error("Erro ao atualizar usuário:", error);
      alert("Erro ao salvar usuário: " + mensagemDeErro(error, "Falha no servidor"));
    }
  };

  const handleDeleteUser = async (userToDelete?: AdminUser) => {
    const target = userToDelete || editingUser;
    if (!target) return;
    if (!window.confirm(`Tem certeza que deseja excluir o usuário ${target.name}? Esta ação é irreversível.`)) return;

    try {
      const res = await api.delete(`/users/${target.id}`);
      if (res.status === 200) {
        alert("Usuário excluído com sucesso!");
        if (editingUser?.id === target.id) closeEditModal();
        fetchAdminUsers();
      }
    } catch (error) {
      // RF17: quem tem histórico de reservas não é excluído — o caminho é anonimizar.
      if (axios.isAxiosError(error) && error.response?.status === 409 && error.response.data?.podeAnonimizar) {
        if (window.confirm(`${mensagemDeErro(error, "")}\n\nAnonimizar ${target.name} agora?`)) {
          await handleAnonimizar(target, false);
        }
        return;
      }
      console.error("Erro ao excluir usuário", error);
      alert("Erro ao excluir: " + mensagemDeErro(error, "Erro de conexão com o servidor."));
    }
  };

  // RNF28 — eliminação dos dados pessoais a pedido do titular, mantendo o
  // histórico de reservas sem identificação.
  const handleAnonimizar = async (target: AdminUser, perguntar = true) => {
    if (
      perguntar &&
      !window.confirm(
        `Anonimizar ${target.name}? Nome, e-mail e R.A. serão apagados, a conta será desativada e as reservas futuras, canceladas. Esta ação é irreversível.`,
      )
    )
      return;
    try {
      const { data } = await api.post(`/users/${target.id}/anonimizar`);
      alert(data.message);
      if (editingUser?.id === target.id) closeEditModal();
      fetchAdminUsers();
    } catch (error) {
      alert("Erro ao anonimizar: " + mensagemDeErro(error, "Erro de conexão com o servidor."));
    }
  };

  // RNF28 — acesso do titular: baixa os dados pessoais, reservas e notificações.
  const handleExportarDados = async (alvoId: string | number, nome: string) => {
    try {
      const { data } = await api.get(`/users/${alvoId}/dados`);
      baixarJson(data, `academai-dados-${String(nome).toLowerCase().replace(/\s+/g, "-")}.json`);
    } catch (error) {
      alert("Erro ao exportar dados: " + mensagemDeErro(error, "Erro de conexão com o servidor."));
    }
  };

  // RF08 — regras de reserva
  const carregarRegras = async () => {
    setRegrasForm(await buscarRegras(true));
  };

  const handleSalvarRegras = async (e: React.FormEvent) => {
    e.preventDefault();
    setSalvandoRegras(true);
    try {
      const { data } = await api.put("/config/reservas", regrasForm);
      setRegrasForm(data.regras);
      await buscarRegras(true);
      alert(data.message);
    } catch (error) {
      alert("Erro ao salvar as regras: " + mensagemDeErro(error, "Erro de conexão com o servidor."));
    } finally {
      setSalvandoRegras(false);
    }
  };

  const aplicarConfigEmail = (dados: ConfigEmail) => {
    setConfigEmail(dados);
    setEmailForm(formularioEmail(dados));
    setEmailTeste((atual) => (emailTesteEditado.current ? atual : dados.admin.email));
    if (!dados.sugestao && !dados.config.servidor) setMostrarAvancado(true);
  };

  const carregarConfigEmail = async () => {
    try {
      const { data } = await api.get<ConfigEmail>("/config/email");
      setConfigEmail(data);
      setEmailForm(formularioEmail(data));
      setEmailTeste((atual) => (emailTesteEditado.current ? atual : data.admin.email));
      if (!data.sugestao && !data.config.servidor) setMostrarAvancado(true);
    } catch (error) {
      setMsgEmail({ tipo: "error", texto: mensagemDeErro(error, "Não foi possível carregar a configuração de e-mail.") });
    }
  };

  const handleSalvarEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setSalvandoEmail(true);
    setMsgEmail({ tipo: "info", texto: "Salvando e testando a conexão com o seu e-mail..." });
    try {
      const corpo: Record<string, unknown> = {
        remetenteNome: emailForm.remetenteNome,
        servidor: emailForm.servidor,
        porta: emailForm.porta ? Number(emailForm.porta) : 0,
        seguranca: emailForm.seguranca,
        urlSistema: emailForm.urlSistema,
      };
      if (emailForm.senha) corpo.senha = emailForm.senha;
      const { data } = await api.put<ConfigEmail>("/config/email", corpo);
      aplicarConfigEmail(data);
      setMsgEmail(data.aviso ? { tipo: "info", texto: data.aviso } : { tipo: "success", texto: data.message || "Configuração salva." });
    } catch (error) {
      setMsgEmail({ tipo: "error", texto: mensagemDeErro(error, "Erro de conexão com o servidor.") });
    } finally {
      setSalvandoEmail(false);
    }
  };

  const handleRemoverConta = async () => {
    if (!window.confirm("Desligar o envio de e-mails e apagar a senha guardada? Os e-mails ficarão só no console do servidor até você informar a senha de novo.")) return;
    setSalvandoEmail(true);
    setMsgEmail(null);
    try {
      const { data } = await api.delete<ConfigEmail>("/config/email/conta");
      aplicarConfigEmail(data);
      setMsgEmail({ tipo: "success", texto: data.message || "Envio desligado." });
    } catch (error) {
      setMsgEmail({ tipo: "error", texto: mensagemDeErro(error, "Erro de conexão com o servidor.") });
    } finally {
      setSalvandoEmail(false);
    }
  };

  const handleTestarEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setTestandoEmail(true);
    setMsgEmail({ tipo: "info", texto: "Conectando ao servidor SMTP..." });
    try {
      const { data } = await api.post("/config/email/teste", { para: emailTeste });
      setMsgEmail({ tipo: "success", texto: data.message });
    } catch (error) {
      setMsgEmail({ tipo: "error", texto: mensagemDeErro(error, "Erro de conexão com o servidor.") });
    } finally {
      setTestandoEmail(false);
    }
  };

  const handleToggleActive = async (user: AdminUser) => {
    const action = user.isActive ? "desativar" : "ativar";
    if (!window.confirm(`Tem certeza que deseja ${action} a conta de ${user.name}?`)) return;

    try {
      // Antes lia localStorage "userToken", chave que o Login nunca grava (o
      // certo e "token"): o header saia "Bearer null" e o backend respondia 401,
      // deixando ativar/desativar conta quebrado. api injeta o token correto.
      await api.put(`/users/${user.id}/toggle-active`);
      alert(`Conta ${action}da com sucesso!`);
      fetchAdminUsers();
    } catch (error) {
      if (axios.isAxiosError(error) && error.response) {
        alert("Erro: " + mensagemDeErro(error, "falha ao alterar a conta."));
        return;
      }
      alert("Erro de conexão ao alterar status.");
    }
  };

  // RF07 - reset offline de senha pelo admin. A senha temporaria e devolvida
  // so aqui (rota protegida) e mostrada ao admin, que a repassa ao usuario.
  const handleResetPassword = async (user: AdminUser) => {
    if (!window.confirm(`Gerar uma senha temporária para ${user.name}? A senha atual deixará de funcionar.`)) return;
    try {
      const { data } = await api.post(`/users/${user.id}/reset-password`);
      alert(`${data.message}\n\nSenha temporária: ${data.tempPassword}`);
    } catch (error) {
      alert("Erro: " + mensagemDeErro(error, "falha ao resetar a senha."));
    }
  };

  // Alterar o papel do usuario (RF04). Vinha do painel admin, que era a unica
  // tela capaz de fazer isso — o perfil editava tudo menos o papel.
  const handleChangeRole = async (userId: string | number) => {
    const chave = String(userId);
    const novoPapel = userRoleEdit[chave];
    if (!novoPapel) return;
    try {
      await api.put(`/users/${userId}`, { role: novoPapel });
      setUserRoleEdit((prev) => {
        const copia = { ...prev };
        delete copia[chave];
        return copia;
      });
      await fetchAdminUsers();
      alert("Perfil atualizado com sucesso!");
    } catch (error) {
      console.error("Erro ao alterar perfil", error);
      alert("Erro ao alterar perfil: " + mensagemDeErro(error, "Erro de conexão."));
    }
  };

  // ── Navegacao por voz das abas administrativas ───────────────────
  // Estes listeners viviam no painel /admin; vieram junto com as telas.
  // Os handlers leem as reservas pendentes e a semana do calendário, que mudam a
  // cada render. O ref guarda a versão atual; os listeners são registrados uma vez.
  const vozAdminRef = useRef<{ tab: (e: Event) => void; acao: (e: Event) => void } | null>(null);
  useEffect(() => {
    const abasDoAdmin = ["overview", "usuarios", "equipamentos", "treinamento"];
    const abasDoProfessor = ["overview"];

    const handleVoiceTab = (e: Event) => {
      const { tab } = (e as CustomEvent).detail as { tab: string };
      const role = localStorage.getItem("userRole");
      const permitidas =
        role === "ADMIN" ? abasDoAdmin : role === "PROFESSOR" ? abasDoProfessor : [];
      if (!permitidas.includes(tab)) {
        console.warn("Aba de voz não permitida para este perfil:", tab);
        return;
      }
      setActiveTab(tab as AbaPerfil);
      if (tab === "overview") {
        fetchPendingReservations();
        if (role === "ADMIN") {
          fetchOverview();
          fetchCalendar(calendarWeekOffset);
        }
      }
      if (tab === "treinamento") fetchDocumentos();
    };

    const handleVoiceAction = (e: Event) => {
      const { action } = (e as CustomEvent).detail as { action: string };
      if (pendingReservations.length === 0) return;
      if (action === "approve-first" || action === "reject-first") {
        setActiveTab("overview");
        handleUpdateReservation(
          pendingReservations[0].id,
          action === "approve-first" ? "APROVADA" : "REJEITADA",
        );
      }
    };

    vozAdminRef.current = { tab: handleVoiceTab, acao: handleVoiceAction };
  });

  useEffect(() => {
    const tab = (e: Event) => vozAdminRef.current?.tab(e);
    const acao = (e: Event) => vozAdminRef.current?.acao(e);
    window.addEventListener("voice-admin-tab", tab);
    window.addEventListener("voice-admin-action", acao);
    return () => {
      window.removeEventListener("voice-admin-tab", tab);
      window.removeEventListener("voice-admin-action", acao);
    };
  }, []);

  // ── Operacao do laboratorio (vinha do painel /admin) ─────────────
  const fetchOverview = async () => {
    setLoadingOverview(true);
    try {
      const res = await api.get("/appointments/overview");
      setOverviewData(res.data);
    } catch (error) {
      console.error("Erro ao buscar visão geral", error);
    } finally {
      setLoadingOverview(false);
    }
  };

  // RF30 — carrega relatório resumido + trilha de auditoria (só admin).
  const fetchRelatorios = async () => {
    setLoadingRelatorios(true);
    try {
      const [resumo, logs] = await Promise.all([
        api.get("/reports/summary"),
        api.get("/audit-logs", { params: { limit: 100 } }),
      ]);
      setReportSummary(resumo.data);
      setAuditLogs(logs.data);
    } catch (error) {
      console.error("Erro ao carregar logs e relatórios", error);
    } finally {
      setLoadingRelatorios(false);
    }
  };

  const fetchPendingReservations = async () => {
    try {
      const res = await api.get("/appointments/pending");
      setPendingReservations(Array.isArray(res.data) ? res.data : []);
    } catch (error) {
      console.error("Erro ao buscar reservas pendentes", error);
    }
  };

  const fetchCalendar = async (weekOffset = 0) => {
    setLoadingCalendar(true);
    try {
      const today = new Date();
      today.setDate(today.getDate() + weekOffset * 7);
      const dayOfWeek = today.getDay();
      const monday = new Date(today);
      monday.setDate(today.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
      const friday = new Date(monday);
      friday.setDate(monday.getDate() + 4);

      // Data local, nao UTC: toISOString() converte o fuso e, no Brasil
      // (UTC-3), depois das 21h a janela virava terca-a-sabado, escondendo
      // as reservas de segunda.
      const iso = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const start = iso(monday);
      const end = iso(friday);

      const res = await api.get("/appointments/all-history");
      const all = Array.isArray(res.data) ? res.data : [];
      setCalendarAppointments(
        all.filter(
          (a: ReservaHistorico) =>
            a.date >= start && a.date <= end &&
            ["APROVADA", "PENDENTE"].includes(a.status),
        ),
      );
    } catch (error) {
      console.error("Erro ao buscar calendário", error);
    } finally {
      setLoadingCalendar(false);
    }
  };

  const handleUpdateReservation = async (
    id: number,
    status: "APROVADA" | "REJEITADA",
  ) => {
    let rejectionReason = "";
    if (status === "REJEITADA") {
      const reason = prompt("Por favor, informe a justificativa para a rejeição:");
      if (reason === null) return; // cancelou
      // RF14 — justificativa obrigatoria; nao deixa enviar em branco.
      if (!reason.trim()) {
        alert("A justificativa da rejeição é obrigatória.");
        return;
      }
      rejectionReason = reason.trim();
    }
    setLoadingRes(true);
    try {
      await api.put(`/appointments/${id}/status`, { status, rejectionReason });
      // As tres secoes dividem a mesma tela e mostram a mesma reserva: sem
      // recarregar as tres, o contador fica um a mais e a agenda continua
      // exibindo PENDENTE numa reserva ja decidida.
      await fetchPendingReservations();
      if (userRole === "ADMIN") {
        await Promise.all([fetchOverview(), fetchCalendar(calendarWeekOffset)]);
      }
      const uid = localStorage.getItem("userId");
      if (uid) fetchAppointments(uid, viewAllAppointments);
    } catch (error) {
      alert(mensagemDeErro(error, "Erro ao atualizar reserva."));
    } finally {
      setLoadingRes(false);
    }
  };

  // ── Treinamento da IA ────────────────────────────────────────────
  const fetchDocumentos = async () => {
    setLoadingDocs(true);
    try {
      const res = await api.get("/train/documents");
      setDocumentos(res.data.documentos || []);
      setTotalVetores(res.data.totalVetores || 0);
    } catch (error) {
      console.error("Erro ao listar documentos da IA", error);
    } finally {
      setLoadingDocs(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
      setMessageAI(`Arquivo selecionado: ${e.target.files[0].name}`);
      setMsgTypeAI("info");
    }
  };

  const handleUploadAI = async () => {
    if (!file) return;
    setLoadingAI(true);
    setMessageAI("Processando o arquivo... isso pode levar alguns segundos.");
    setMsgTypeAI("info");

    const formData = new FormData();
    formData.append("acesso", acessoUpload); // RN12 — antes do arquivo, para o multer já ter o campo
    formData.append("file", file);

    try {
      const res = await api.post("/train", formData, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      // O backend ja devolvia estes numeros; a tela antiga os descartava e
      // escrevia so "IA Treinada com sucesso!".
      const { blocosIndexados, totalVetores: total, versao } = res.data || {};
      setMessageAI(
        blocosIndexados !== undefined
          ? `Documento indexado${versao > 1 ? ` como versão ${versao} (a anterior saiu do índice)` : ""}: ${blocosIndexados} bloco(s) novo(s), ${total} no total.`
          : "Documento indexado com sucesso!",
      );
      setMsgTypeAI("success");
      setFile(null);
      await fetchDocumentos();
    } catch (error) {
      setMessageAI(mensagemDeErro(error, "Erro de conexão."));
      setMsgTypeAI("error");
    } finally {
      setLoadingAI(false);
    }
  };

  // RN12 — muda quem pode ler o documento.
  const handleAcessoDocumento = async (nome: string, acesso: NivelAcesso) => {
    try {
      const res = await api.put(`/train/documents/${encodeURIComponent(nome)}/acesso`, { acesso });
      setMessageAI(res.data.message);
      setMsgTypeAI("success");
      await fetchDocumentos();
    } catch (error) {
      setMessageAI(mensagemDeErro(error, "Erro ao alterar o acesso do documento."));
      setMsgTypeAI("error");
    }
  };

  const handleDeleteDocumento = async (nome: string, rotulo = nome) => {
    if (!window.confirm(`Remover "${rotulo}" da base de conhecimento?\nA assistente deixará de responder com base nele.`)) return;
    try {
      const res = await api.delete(`/train/documents/${encodeURIComponent(nome)}`);
      setMessageAI(`"${rotulo}" removido (-${res.data.vetoresRemovidos} blocos).`);
      setMsgTypeAI("success");
      await fetchDocumentos();
    } catch (error) {
      setMessageAI(mensagemDeErro(error, "Erro ao remover documento."));
      setMsgTypeAI("error");
    }
  };

  const formatarTamanho = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const handleDeleteEquipment = async (id: number, name: string) => {
    if (!window.confirm(`Tem certeza que deseja excluir o equipamento "${name}"?\nA exclusão é irreversível e só é permitida para equipamentos sem reservas no histórico; para tirá-lo de uso, altere o status para Manutenção.`)) return;

    try {
      const res = await api.delete(`/equipment/${id}`);
      if (res.status === 200) {
        alert("Equipamento excluído com sucesso!");
        fetchEquipment();
      }
    } catch (error) {
      console.error("Erro ao excluir equipamento", error);
      alert("Erro ao excluir: " + mensagemDeErro(error, "Erro de conexão com o servidor."));
    }
  };

  // Ao carregar a página
  // Carga inicial do perfil, uma vez ao montar. As funções de busca são recriadas a
  // cada render; o ref aponta para a versão atual, e o efeito de montagem só a chama.
  const carregarPerfilRef = useRef<() => void>(() => {});
  useEffect(() => {
    carregarPerfilRef.current = () => {
      // Busca os dados salvos no localStorage (pelo Login.tsx)
      // E-mail e R.A. vêm da sessão em memória (RNF26); o efeito abaixo os
      // preenche quando a sessão termina de ser restaurada.
      const name = usuarioSessao?.name || localStorage.getItem("userName") || "Usuário";
      const email = usuarioSessao?.email || "Não informado";
      const ra = usuarioSessao?.ra || "Não informado";

      const role = localStorage.getItem("userRole") || "ALUNO";
      const userId = localStorage.getItem("userId");

      // Sem sessao nao ha perfil para mostrar. Isto vinha da protecao que o
      // AdminTrain tinha; ao aposentar o /admin, o redirecionamento para ca
      // ficou incondicional e um visitante anonimo via um perfil vazio
      // ("Usuario", sem dados) em vez de ser mandado ao login.
      if (!userId) {
        navigate("/login", { state: { from: "/perfil" } });
        return;
      }

      // Atualiza o estado
      setUserData({ name, email, ra });
      setUserRole(role);

      // Se tiver ID, busca os agendamentos no banco e as estatísticas dinâmicas
      if (userId) {
        fetchAppointments(userId, false);
        fetchStats(userId);
      }

      // Quem aprova reservas precisa da contagem logo na entrada, para o
      // marcador da aba aparecer sem precisar abri-la.
      if (role === "ADMIN" || role === "PROFESSOR") {
        fetchPendingReservations();

        // Quem chega pela pilula da Home ou por um /admin antigo quer a tela de
        // operacao, nao os proprios agendamentos.
        if ((location.state as { aba?: string } | null)?.aba === "overview") {
          setActiveTab("overview");
          if (role === "ADMIN") {
            fetchOverview();
            fetchCalendar(0);
          }
        }
      }
    };
  });

  useEffect(() => {
    carregarPerfilRef.current();
  }, []);

  // Dados pessoais da sessão (restaurada pelo cookie depois do primeiro render).
  useEffect(() => {
    if (!usuarioSessao) return;
    setUserData({
      name: usuarioSessao.name,
      email: usuarioSessao.email || "Não informado",
      ra: usuarioSessao.ra || "Não informado",
    });
  }, [usuarioSessao]);

  // Recarrega agendamentos ao mudar o toggle
  useEffect(() => {
    const userId = localStorage.getItem("userId");
    if (userId) {
      fetchAppointments(userId, viewAllAppointments);
    }
  }, [viewAllAppointments]);

  // Função para buscar agendamentos no servidor
  const fetchAppointments = async (id: string, all: boolean) => {
    try {
      const url = all ? '/appointments/all-history' : `/appointments/${id}`;
      const res = await api.get(url);
      setAppointments(Array.isArray(res.data) ? res.data : []);
    } catch (e) {
      console.error("Erro ao buscar histórico:", e);
    }
  };

  const handleCancelAppointment = async (apptId: number) => {
    if (!window.confirm("Tem certeza que deseja cancelar esta reserva?")) return;

    const userId = localStorage.getItem("userId");
    try {
      const res = await api.put(`/appointments/${apptId}/cancel`);
      if (res.status === 200) {
        alert("Reserva cancelada com sucesso!");
        if (userId) fetchAppointments(userId, viewAllAppointments);
      }
    } catch (error) {
      console.error("Erro ao cancelar reserva:", error);
      alert("Erro ao cancelar: " + mensagemDeErro(error, "Erro de conexão"));
    }
  };

  const fetchAdminUsers = async () => {
    try {
      const res = await api.get("/users");
      const data = res.data;
      setAdminUsers(Array.isArray(data) ? data : []);
    } catch (e) {
      console.error("Erro ao buscar usuários do admin:", e);
    }
  };

  const fetchEquipment = async () => {
    try {
      const res = await fetch(`${API_URL}/api/equipment`);
      const data = await res.json();
      if (!Array.isArray(data)) return;

      // Mesmo agrupamento do catalogo publico, para as duas telas contarem a
      // mesma historia. O grupo vem do campo `modelo`, nao de regex no nome.
      const grupos = agruparPorModelo(data).map((g) => ({
        id: g.unidades[0].id,
        name: g.name,
        description: g.description,
        status: g.status,
        imagePath: g.imagePath || g.img,
        quantity: g.quantidade,
        items: g.unidades,
      }));

      setEquipmentItems(grupos as EquipmentItem[]);
    } catch (e) {
      console.error("Erro ao buscar/agrupar equipamentos do admin:", e);
    }
  };

  const fetchBlockedDates = async () => {
    try {
      const res = await api.get('/blocked-dates');
      setBlockedDates(res.data);
    } catch (e) {
      console.error("Erro ao buscar datas bloqueadas", e);
    }
  };

  const handleAddBlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if(!blockDateStr) return;
    try {
      // O seletor lista modelos; o bloqueio vale para todas as unidades do modelo
      // (antes só a primeira unidade era bloqueada).
      const grupo = equipmentItems.find((eq) => String(eq.id) === String(blockEquipmentId));
      const unidades = blockEquipmentId
        ? (grupo?.items?.length ? grupo.items.map((u) => u.id) : [blockEquipmentId])
        : [null];
      for (const equipmentId of unidades) {
        await api.post('/blocked-dates', { date: blockDateStr, reason: blockReason, equipmentId });
      }
      alert("Data bloqueada com sucesso!");
      fetchBlockedDates();
      setBlockDateStr('');
      setBlockReason('');
      setBlockEquipmentId('');
    } catch (error) {
      alert("Erro ao bloquear data: " + mensagemDeErro(error, "Verifique se a data já está bloqueada."));
    }
  };

  const handleRemoveBlock = async (id: number) => {
    if(!window.confirm("Deseja remover este bloqueio?")) return;
    try {
      await api.delete(`/blocked-dates/${id}`);
      fetchBlockedDates();
    } catch {
      alert("Erro ao remover bloqueio.");
    }
  };

  const isAdmin = userRole === "ADMIN";
  // O professor nao administra cadastro (por isso nao ve usuarios, equipamentos
  // nem treinamento da IA), mas aprova reservas.
  const podeAprovar = isAdmin || userRole === "PROFESSOR";

  useEffect(() => {
    if (isAdmin) {
      fetchAdminUsers();
      fetchEquipment();
      fetchBlockedDates();
      carregarRegras();
      carregarConfigEmail();
    }
  }, [isAdmin]);

  const displayRole = isAdmin
    ? "Administrador"
    : userRole === "TEACHER" || userRole === "PROFESSOR"
      ? "Professor"
      : "Aluno";

  const totalReservations = appointments.length;

  // Estatísticas dinâmicas (RF17) — substituem valores hard-coded
  const fetchStats = async (userId: string) => {
    setLoadingStats(true);
    try {
      const res = await api.get(`/users/${userId}/stats`);
      setSemesterStats(res.data);
    } catch (e) {
      console.error('Erro ao buscar estatísticas:', e);
    } finally {
      setLoadingStats(false);
    }
  };

  const { semesterHours, projectCount, completedTrainings: trainingsStr } = semesterStats;

  // Monta array booleano de treinamentos concluídos a partir da string CSV do banco
  const completedTrainings = trainingModules.map(module =>
    trainingsStr.split(',').map(t => t.trim()).includes(module)
  );

  const filteredAppointments =
    appointmentFilter === "todos"
      ? appointments
      : appointments.filter((appt) => {
        if (!appt.status) return false;
        const s = appt.status.toLowerCase();
        if (appointmentFilter === "cancelado") return s === "cancelada" || s === "cancelado";
        if (appointmentFilter === "aprovado") return s === "aprovada" || s === "aprovado";
        if (appointmentFilter === "concluido") return s === "concluida" || s === "concluido";
        if (appointmentFilter === "pendente") return s === "pendente";
        if (appointmentFilter === "rejeitado") return s === "rejeitada" || s === "rejeitado" || s === "recusado";
        return s === appointmentFilter;
      });

  const filteredUsers = adminUsers.filter((user) => {
    const term = userSearch.trim().toLowerCase();
    if (!term) return true;
    if (searchFilter === "nome") return user.name.toLowerCase().includes(term);
    if (searchFilter === "email")
      return user.email.toLowerCase().includes(term);
    if (searchFilter === "ra")
      return (user.ra ?? "").toLowerCase().includes(term);
    return (
      user.name.toLowerCase().includes(term) ||
      user.email.toLowerCase().includes(term) ||
      (user.ra ?? "").toLowerCase().includes(term)
    );
  });

  const needsTraining = (item: EquipmentItem) => {
    const parsed = parseEquipmentDescription(item.description);
    return (
      parsed.requiresTraining || item.name?.toLowerCase().includes("cortadora")
    );
  };

  const sortedAppointments = [...appointments].sort((a, b) => {
    const dateA = a.date || "";
    const dateB = b.date || "";
    if (dateA !== dateB) return dateA.localeCompare(dateB);
    return (a.startTime || "").localeCompare(b.startTime || "");
  });

  // O card se chama "Próximo agendamento", mas nao olhava data nenhuma: pegava
  // a primeira reserva da lista, mesmo vencida. E o filtro de canceladas nunca
  // funcionou, porque o banco grava CANCELADA e a comparacao era com
  // "cancelado" no masculino.
  const hojeISO = new Date().toISOString().slice(0, 10);
  const upcomingAppointment = sortedAppointments.find((appt) => {
    const s = appt.status?.toLowerCase() ?? "";
    const ativa = s !== "cancelada" && s !== "cancelado"
      && s !== "rejeitada" && s !== "rejeitado"
      && s !== "concluida" && s !== "concluido";
    return ativa && (appt.date || "") >= hojeISO;
  });

  // O próprio usuário altera nome e e-mail (Configurações → Dados pessoais).
  const handleMeusDadosSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSalvandoDados(true);
    try {
      const { data } = await api.put<{ user: RespostaSessao }>("/users/me", {
        name: meuNome,
        email: meuEmail,
      });
      // Atualiza a sessão (navbar e localStorage) com o nome e o e-mail novos.
      login({ ...data.user, token: getAccessToken() || "" });
      setUserData((prev) => ({ ...prev, name: data.user.name, email: data.user.email }));
      // O e-mail do admin é a conta de envio: atualiza o cartão "E-mail de envio".
      if (userRole === "ADMIN") carregarConfigEmail();
      alert("Dados atualizados com sucesso.");
    } catch (error) {
      alert("Erro ao salvar seus dados: " + mensagemDeErro(error, "falha de conexão com o servidor."));
    } finally {
      setSalvandoDados(false);
    }
  };

  const handlePasswordUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (currentPassword.length < 8)
      return alert("A senha deve ter no mínimo 8 caracteres."); // RF01
    const erroSenha = erroDeSenha(newPassword); // RF07: mesma política do cadastro (RF01)
    if (erroSenha) return alert(erroSenha);
    if (newPassword !== confirmPassword)
      return alert("As senhas não coincidem.");

    try {
      // O backend identifica o usuario pelo token; o corpo leva so as senhas.
      await api.post("/change-password", { currentPassword, newPassword });
      // Trocar a senha encerra todas as sessões (sessionVersion), inclusive esta:
      // sem isso, a próxima ação da tela daria 401 e mandaria ao login sem explicar.
      await logout();
      alert("Senha atualizada com sucesso! Faça login novamente.");
      navigate("/login");
    } catch (error) {
      alert("Erro: " + mensagemDeErro(error, "falha de conexão com o servidor."));
    }
  };

  const handleToggleStatus = async (item: EquipmentItem) => {
    try {
      const newStatus = ehManutencao(item.status) ? STATUS.DISPONIVEL : STATUS.MANUTENCAO;

      const formData = new FormData();
      formData.append('name', item.name);
      formData.append('status', newStatus);
      formData.append('description', '');
      formData.append('specs', '');
      formData.append('requiresTraining', 'false');
      formData.append('quantity', '1');

      const res = await api.put(`/equipment/${item.id}`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });

      if (res.status === 200) {
        if (pauseModalGroup) {
          setPauseModalGroup((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              items: prev.items?.map((i) =>
                i.id === item.id ? { ...i, status: newStatus } : i,
              ),
            };
          });
        }
        fetchEquipment();
      }
    } catch (error) {
      console.error("Erro ao atualizar status", error);
      alert("Erro ao atualizar status: " + mensagemDeErro(error, "Erro de conexão."));
    }
  };

  const handleGroupPauseClick = (group: EquipmentItem) => {
    if (group.quantity === 1 && group.items && group.items.length > 0) {
      handleToggleStatus(group.items[0]);
    } else {
      setPauseModalGroup(group);
    }
  };

  const openEditEquipment = (item: EquipmentItem) => {
    setEditingEquipment(item);
    setEditEquipmentName(item.name);

    const { specs, description, requiresTraining } = parseEquipmentDescription(
      item.description,
    );

    setEditEquipmentSpecs(specs);
    setEditEquipmentDescription(description);
    setEditEquipmentQuantity(item.quantity || 1);
    setEditEquipmentStatus(item.status);
    setEditEquipmentRequiresTraining(requiresTraining);
    setIsEditEquipmentModalOpen(true);
  };

  const closeEditEquipmentModal = () => {
    setIsEditEquipmentModalOpen(false);
    setEditingEquipment(null);
    setEditEquipmentName("");
    setEditEquipmentSpecs("");
    setEditEquipmentDescription("");
    setEditEquipmentQuantity(1);
    setEditEquipmentStatus(STATUS.DISPONIVEL);
    setEditEquipmentRequiresTraining(false);
  };

  const handleEditEquipmentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingEquipment || !editingEquipment.items?.[0]) return;

    try {
      const equipmentId = editingEquipment.items[0].id;
      const formData = new FormData();
      formData.append('name', editEquipmentName);
      formData.append('specs', editEquipmentSpecs);
      formData.append('description', editEquipmentDescription);
      formData.append('quantity', String(editEquipmentQuantity));
      formData.append('status', editEquipmentStatus);
      formData.append('requiresTraining', String(editEquipmentRequiresTraining));

      const res = await api.put(`/equipment/${equipmentId}`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });

      if (res.status === 200) {
        await fetchEquipment();
        closeEditEquipmentModal();
        alert("Equipamento atualizado com sucesso.");
      }
    } catch (error) {
      console.error("Erro ao atualizar equipamento:", error);
      alert("Erro ao salvar equipamento: " + mensagemDeErro(error, "Falha no servidor"));
    }
  };

  const openAddEquipmentModal = () => {
    setAddEquipmentName("");
    setAddEquipmentSpecs("");
    setAddEquipmentDescription("");
    setAddEquipmentQuantity(1);
    setAddEquipmentStatus(STATUS.DISPONIVEL);
    setAddEquipmentRequiresTraining(false);
    setAddEquipmentImageFile(null);
    setAddEquipmentImagePreview(null);
    setIsAddEquipmentModalOpen(true);
  };

  const closeAddEquipmentModal = () => {
    setIsAddEquipmentModalOpen(false);
    setAddEquipmentImagePreview(null);
    setAddEquipmentImageFile(null);
  };

  const handleAddEquipmentImageChange = (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (file) {
      setAddEquipmentImageFile(file);
      const reader = new FileReader();
      reader.onloadend = () =>
        setAddEquipmentImagePreview(reader.result as string);
      reader.readAsDataURL(file);
    }
  };

  const handleAddEquipmentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addEquipmentName.trim()) return;

    try {
      const formData = new FormData();
      formData.append("name", addEquipmentName.trim());
      formData.append("specs", addEquipmentSpecs);
      formData.append("description", addEquipmentDescription);
      formData.append("quantity", String(addEquipmentQuantity));
      formData.append("status", addEquipmentStatus);
      formData.append("requiresTraining", String(addEquipmentRequiresTraining));
      if (addEquipmentImageFile) {
        formData.append("image", addEquipmentImageFile);
      }

      const res = await api.post("/equipment", formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });

      if (res.status === 201 || res.status === 200) {
        await fetchEquipment();
        closeAddEquipmentModal();
        alert("Equipamento adicionado com sucesso!");
      }
    } catch (error) {
      console.error("Erro ao adicionar equipamento:", error);
      alert("Erro ao adicionar equipamento: " + mensagemDeErro(error, "Falha no servidor"));
    }
  };

  // ── Leitura de Tela por Voz ─────────────────────────────
  useEffect(() => {
    const handleReadScreen = () => {
      let text = `Você está na página do seu perfil, ${userData.name}. `;
      if (isAdmin) {
         text += `Você está na visão de administrador. Existem ${adminUsers.length} usuários cadastrados e ${appointments.length} agendamentos no histórico.`;
      } else {
         text += `Este semestre você tem ${totalReservations} reservas concluídas, totalizando ${semesterHours} horas de uso em ${projectCount} projetos. Você concluiu ${completedTrainings.filter(Boolean).length} de ${trainingModules.length} treinamentos disponíveis.`;
      }
      window.dispatchEvent(new CustomEvent('voice-speak', { detail: { text } }));
    };
    window.addEventListener('voice-read-screen', handleReadScreen);
    return () => window.removeEventListener('voice-read-screen', handleReadScreen);
  }, [userData.name, isAdmin, totalReservations, semesterHours, projectCount, completedTrainings, adminUsers.length, appointments.length]);

  return (
    <div className="profile-container">
      <div className="profile-grid">
        {/* COLUNA 1: CARTÃO DE DADOS PESSOAIS*/}
        <div className="profile-card info-card">
          {/* Avatar com a inicial do nome */}
          <div className="avatar-circle">
            {userData.name.charAt(0).toUpperCase()}
          </div>

          <div className="profile-heading">
            <div>
              <h2>{userData.name}</h2>
              <span className="role-pill">{displayRole}</span>
            </div>
          </div>

          <div className="info-row">
            <span>E-mail</span>
            <strong>{userData.email}</strong>
          </div>
          <div className="info-row2">
            <span>R.A.</span>
            <strong>{userData.ra}</strong>
          </div>

          <hr className="divider" />

          {!isAdmin && (
            <>
              <p className="semestre-label">Uso neste Semestre</p>
              <div className="stats-grid">
                <div className="stats-card">
                  <span>Reservas</span>
                  <strong>{totalReservations}</strong>
                </div>
                <div className="stats-card">
                  <span>Horas</span>
                  <strong>{loadingStats ? '…' : `${semesterHours}h`}</strong>
                </div>
                <div className="stats-card">
                  <span>Equipamentos</span>
                  <strong>{loadingStats ? '…' : projectCount}</strong>
                </div>
              </div>

              <div className="training-header">
                <h3 className="training-title">Treinamentos</h3>
                <h3 className="training-counter">
                  {completedTrainings.filter(Boolean).length}/
                  {trainingModules.length}
                </h3>
              </div>
              <ul className="training-list">
                {trainingModules.map((training, index) => (
                  <li
                    key={training}
                    className={completedTrainings[index] ? "done" : "pending"}
                  >
                    <span
                      className={`training-dot ${completedTrainings[index] ? "training-dot-done" : "training-dot-todo"}`}
                    >
                      <Circle size={10} fill="currentColor" aria-hidden="true" />
                    </span>
                    <span>{training}</span>
                    {completedTrainings[index] && (
                      <span className="training-check"><Check size={14} aria-hidden="true" /></span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="training-note">
                Necessário para reservar certos equipamentos.
              </p>
            </>
          )}
        </div>

        {/* COLUNA 2: AGENDAMENTOS / CONFIGURAÇÕES */}
        <div className="profile-card right-panel">
          <div className="panel-tabs">
            <button
              type="button"
              className={`panel-tab ${activeTab === "agendamentos" ? "active" : ""}`}
              onClick={() => setActiveTab("agendamentos")}
            >
              Agendamentos
              <span className="tab-badge">{appointments.length}</span>
            </button>
            {/* Operacao do laboratorio, vinda do painel /admin aposentado.
                Numeros, aprovacoes e agenda da semana sao recortes das mesmas
                reservas, entao dividem uma aba so em vez de tres. */}
            {podeAprovar && (
              <button
                type="button"
                className={`panel-tab ${activeTab === "overview" ? "active" : ""}`}
                onClick={() => {
                  setActiveTab("overview");
                  fetchPendingReservations();
                  if (isAdmin) {
                    fetchOverview();
                    fetchCalendar(calendarWeekOffset);
                  }
                }}
              >
                {isAdmin ? "Visão Geral" : "Reservas Pendentes"}
                {pendingReservations.length > 0 && (
                  <span className="tab-badge-alerta">{pendingReservations.length}</span>
                )}
              </button>
            )}
            {isAdmin && (
              <>
                <button
                  type="button"
                  className={`panel-tab ${activeTab === "usuarios" ? "active" : ""}`}
                  onClick={() => setActiveTab("usuarios")}
                >
                  Usuários
                </button>
                <button
                  type="button"
                  className={`panel-tab ${activeTab === "equipamentos" ? "active" : ""}`}
                  onClick={() => setActiveTab("equipamentos")}
                >
                  Equipamentos
                </button>
                <button
                  type="button"
                  className={`panel-tab ${activeTab === "treinamento" ? "active" : ""}`}
                  onClick={() => { setActiveTab("treinamento"); fetchDocumentos(); }}
                >
                  Treinamento IA
                </button>
                <button
                  type="button"
                  className={`panel-tab ${activeTab === "relatorios" ? "active" : ""}`}
                  onClick={() => { setActiveTab("relatorios"); fetchRelatorios(); }}
                >
                  Logs e Relatórios
                </button>
              </>
            )}
            <button
              type="button"
              className={`panel-tab ${activeTab === "configuracoes" ? "active" : ""}`}
              onClick={() => setActiveTab("configuracoes")}
            >
              Configurações
            </button>
          </div>

          {activeTab === "agendamentos" ? (
            <div className="panel-content">
              {upcomingAppointment ? (
                <div className="upcoming-card">
                  <div className="upcoming-date">
                    <strong>
                      {new Date(upcomingAppointment.date)
                        .getDate()
                        .toString()
                        .padStart(2, "0")}
                    </strong>
                    <span>
                      {new Date(upcomingAppointment.date).toLocaleDateString(
                        "pt-BR",
                        { month: "short", weekday: "short" },
                      )}
                    </span>
                  </div>
                  <div className="upcoming-meta">
                    <span className="upcoming-label">Próximo agendamento</span>
                    <strong>
                      {upcomingAppointment.equipment || "Agendamento"}
                    </strong>
                    <p>
                      {formatarIntervalo(
                        upcomingAppointment.startTime,
                        upcomingAppointment.endTime,
                      )}{" "}
                      •{" "}
                      {/* As rotas de reserva não trazem sala: o texto é sempre este. */}
                      Sala não informada
                    </p>
                  </div>
                  <div className="upcoming-actions">
                    <button type="button" className="secondary-btn" onClick={() => {
                      if (appointments.length > 0) {
                        setSelectedAppointment(appointments[0]);
                      }
                    }}>
                      Ver detalhes
                    </button>
                    <button type="button" className="ghost-btn" onClick={() => {
                      alert("Para reagendar, cancele este agendamento na lista abaixo e faça um novo na tela de Equipamentos.");
                    }}>
                      Reagendar
                    </button>
                  </div>
                </div>
              ) : (
                // Este card mostra so o proximo agendamento futuro, entao
                // "nenhum encontrado" mentia quando havia varios no passado.
                <div className="empty-card">Nenhum agendamento futuro.</div>
              )}

              {userRole === "ADMIN" && (
                <div className="pf-s01">
                  <label className="pf-s02">
                    <input 
                      type="checkbox" 
                      checked={viewAllAppointments} 
                      onChange={(e) => setViewAllAppointments(e.target.checked)} 
                      className="pf-s03"
                    />
                    Ver todos os agendamentos (Histórico Global)
                  </label>
                </div>
              )}

              <div className="filter-row">
                {[
                  "todos",
                  "aprovado",
                  "pendente",
                  "concluido",
                  "cancelado",
                ].map((status) => (
                  <button
                    key={status}
                    type="button"
                    className={`filter-chip ${appointmentFilter === status ? "active" : ""}`}
                    onClick={() => setAppointmentFilter(status as typeof appointmentFilter)}
                  >
                    {status === "todos"
                      ? "Todos"
                      : status.charAt(0).toUpperCase() + status.slice(1)}
                  </button>
                ))}
              </div>

              <ul className="schedule-list">
                {filteredAppointments.length === 0 ? (
                  <li className="schedule-empty">
                    {/* Culpar o filtro quando o banco esta vazio manda o
                        usuario procurar no lugar errado. */}
                    {appointments.length === 0
                      ? "Nenhuma reserva cadastrada ainda."
                      : "Nenhuma reserva com este status."}
                  </li>
                ) : (
                  filteredAppointments.map((appt) => (
                    <li key={appt.id} className="schedule-item">
                      <div>
                        <strong>{appt.equipment || "Agendamento"}</strong>
                        {viewAllAppointments && appt.user && (
                          <div className="pf-s04">
                            <User size={16} aria-hidden="true" /> {appt.user} ({appt.userRole})
                          </div>
                        )}
                        <p>
                          {appt.date
                            ? appt.date.split("-").reverse().join("/")
                            : "Data não informada"}{" "}
                          • {formatarIntervalo(appt.startTime, appt.endTime)}
                        </p>
                      </div>
                      <div className="schedule-meta">
                        <span className={`perfil-status-badge ${appt.status}`}>
                          {appt.status}
                        </span>
                        <div className="schedule-actions">
                          <button type="button" className="secondary-btn" onClick={() => setSelectedAppointment(appt)}>
                            Ver detalhes
                          </button>
                          <button type="button" className="ghost-btn" onClick={() => alert("Para reagendar, cancele este agendamento e faça um novo na tela de Equipamentos.")}>
                            Reagendar
                          </button>
                          {['PENDENTE', 'APROVADO', 'APROVADA'].includes(appt.status?.toUpperCase()) && (
                            <button type="button" className="ghost-btn danger" onClick={() => handleCancelAppointment(appt.id)}>
                              Cancelar
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  ))
                )}
              </ul>
            </div>
          ) : activeTab === "overview" ? (
            <div className="panel-content">
              <div className="admin-panel-header">
                <div>
                  <h2>{isAdmin ? "Visão geral" : "Reservas pendentes"}</h2>
                  <p>
                    {isAdmin
                      ? "O movimento do laboratório: números, aprovações e a agenda da semana."
                      : "Reservas aguardando sua decisão."}
                  </p>
                </div>
              </div>

              {/* Números e calendário são exclusivos do ADMIN porque as rotas
                  /appointments/overview e /all-history exigem esse papel. O
                  professor recebe só o bloco de aprovações. */}
              {isAdmin && (
                loadingOverview || !overviewData ? (
                  <p className="treino-ajuda">Carregando dados...</p>
                ) : (
                  <div className="visao-numeros">
                    <div className="numero-card">
                      <span>Reservas hoje</span>
                      <strong>{overviewData.todayAppointments?.length ?? 0}</strong>
                    </div>
                    <div className="numero-card">
                      <span>Reservas na semana</span>
                      <strong>{overviewData.weekAppointments?.length ?? 0}</strong>
                    </div>
                    <div className="numero-card alerta">
                      <span>Pendentes</span>
                      <strong>{overviewData.pendingCount ?? 0}</strong>
                    </div>
                  </div>
                )
              )}

              {/* Aprovações: a parte acionável, logo depois dos números. */}
              <div className="settings-card">
                <h3>
                  Aprovações pendentes
                  {pendingReservations.length > 0 && (
                    <span className="tab-badge-alerta">{pendingReservations.length}</span>
                  )}
                </h3>
                {pendingReservations.length === 0 ? (
                  <p className="treino-ajuda">Nenhuma reserva pendente no momento.</p>
                ) : (
                  <ul className="pendentes-lista">
                    {pendingReservations.map((res) => (
                      <li key={res.id} className="pendente-item">
                        <div className="pendente-info">
                          <strong>
                            {res.user?.name}{" "}
                            <span className="pendente-ra">R.A. {res.user?.ra || "—"}</span>
                          </strong>
                          <span>{res.equipment?.name}</span>
                          <span>
                            {res.date?.split("-").reverse().join("/")} •{" "}
                            {formatarIntervalo(res.time, res.endTime)}
                          </span>
                          {res.justification && (
                            <p className="pendente-justificativa">"{res.justification}"</p>
                          )}
                        </div>
                        <div className="pendente-acoes">
                          <button
                            type="button"
                            className="ghost-btn small success"
                            disabled={loadingRes}
                            onClick={() => handleUpdateReservation(res.id, "APROVADA")}
                          >
                            Aprovar
                          </button>
                          <button
                            type="button"
                            className="ghost-btn small danger"
                            disabled={loadingRes}
                            onClick={() => handleUpdateReservation(res.id, "REJEITADA")}
                          >
                            Rejeitar
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Agenda da semana, fechando a visão do laboratório. */}
              {isAdmin && (
                <div className="settings-card">
                  <div className="calendario-cabecalho">
                    <h3>Agenda da semana</h3>
                    <div className="semana-nav">
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => { const w = calendarWeekOffset - 1; setCalendarWeekOffset(w); fetchCalendar(w); }}
                      >
                        Anterior
                      </button>
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => { setCalendarWeekOffset(0); fetchCalendar(0); }}
                      >
                        Hoje
                      </button>
                      <button
                        type="button"
                        className="ghost-btn small"
                        onClick={() => { const w = calendarWeekOffset + 1; setCalendarWeekOffset(w); fetchCalendar(w); }}
                      >
                        Próxima
                      </button>
                    </div>
                  </div>

                  {loadingCalendar ? (
                    <p className="treino-ajuda">Carregando agenda...</p>
                  ) : calendarAppointments.length === 0 ? (
                    <p className="treino-ajuda">
                      Nenhuma reserva aprovada ou pendente nesta semana.
                    </p>
                  ) : (
                    <ul className="doc-lista">
                      {[...calendarAppointments]
                        // O sort antigo usava a.time, que nao existe nesta rota:
                        // com duas reservas no mesmo dia, estourava a renderizacao.
                        .sort(
                          (a, b) =>
                            (a.date || "").localeCompare(b.date || "") ||
                            (a.startTime || "").localeCompare(b.startTime || ""),
                        )
                        .map((appt) => {
                          const dia = new Date(appt.date + "T12:00:00").toLocaleDateString(
                            "pt-BR",
                            { weekday: "long", day: "2-digit", month: "2-digit" },
                          );
                          const aprovada = appt.status === "APROVADA";
                          return (
                            <li key={appt.id} className="doc-item">
                              <div className="doc-info">
                                {/* Esta rota devolve equipment e user como TEXTO,
                                    nao como objeto — o codigo antigo lia
                                    equipment.name e mostrava vazio. */}
                                <strong className="pf-s05">{dia}</strong>
                                <span>
                                  {formatarIntervalo(appt.startTime, appt.endTime)}{" "}
                                  &middot; {appt.equipment || "—"}
                                </span>
                                <span>
                                  {appt.user} ({appt.userRole})
                                </span>
                              </div>
                              <span className={`status-pill ${aprovada ? "disponivel" : "manutencao"}`}>
                                {appt.status}
                              </span>
                            </li>
                          );
                        })}
                    </ul>
                  )}
                </div>
              )}
            </div>
          ) : activeTab === "usuarios" ? (
            <div className="panel-content admin-users-panel">
              <div className="admin-panel-header">
                <div>
                  <h2>Usuários</h2>
                  <p>
                    {adminUsers.length} de {adminUsers.length} usuários
                  </p>
                </div>
              </div>

              <div className="search-row">
                <input
                  type="text"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder="Buscar por nome, e-mail ou R.A..."
                />
              </div>

              <div className="filter-row users-filter-row">
                {["todos", "nome", "email", "ra"].map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    className={`filter-chip ${searchFilter === filter ? "active" : ""}`}
                    onClick={() => setSearchFilter(filter as typeof searchFilter)}
                  >
                    {filter === "todos"
                      ? "Todos"
                      : filter === "nome"
                        ? "Nome"
                        : filter === "email"
                          ? "E-mail"
                          : "R.A."}
                  </button>
                ))}
              </div>

              <div className="user-table-wrapper">
                <table className="user-table">
                  <thead>
                    <tr>
                      <th>Usuário</th>
                      <th>E-mail</th>
                      <th>Perfil</th>
                      <th>Status</th>
                      <th>Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUsers.map((user) => (
                      <tr key={user.id}>
                        <td className="user-name-cell">{user.name}</td>
                        <td>{user.email}</td>
                        <td>
                          <div className="role-cell">
                            <select
                              className="role-select"
                              value={userRoleEdit[String(user.id)] ?? user.role ?? "ALUNO"}
                              disabled={user.role === "ADMIN"}
                              title={
                                user.role === "ADMIN"
                                  ? "O perfil de um administrador não pode ser alterado"
                                  : "Alterar perfil de acesso"
                              }
                              onChange={(e) =>
                                setUserRoleEdit((prev) => ({ ...prev, [String(user.id)]: e.target.value }))
                              }
                            >
                              <option value="ALUNO">Estudante</option>
                              <option value="PROFESSOR">Professor</option>
                              <option value="ADMIN">Administrador</option>
                            </select>
                            {userRoleEdit[String(user.id)] &&
                              userRoleEdit[String(user.id)] !== user.role && (
                              <button
                                type="button"
                                className="ghost-btn small success"
                                onClick={() => handleChangeRole(user.id)}
                              >
                                Salvar
                              </button>
                            )}
                          </div>
                        </td>
                        <td>
                          <span className={`status-pill ${user.isActive === false ? 'manutencao' : 'disponivel'}`}>
                            {user.isActive === false ? 'DESATIVADO' : 'ATIVO'}
                          </span>
                        </td>
                        <td>
                          <div className="user-actions">
                            <button
                              type="button"
                              className="icon-action"
                              onClick={() => openEditUser(user)}
                              disabled={user.role === "ADMIN"}
                              aria-label="Editar usuário"
                              title={
                                user.role === "ADMIN"
                                  ? "Perfis de administrador não podem ser editados"
                                  : "Editar usuário"
                              }
                            >
                              <Pencil size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className={`icon-action ${user.isActive === false ? "success" : "danger"}`}
                              onClick={() => handleToggleActive(user)}
                              aria-label={user.isActive === false ? "Ativar conta" : "Desativar conta"}
                              title={user.isActive === false ? "Ativar conta" : "Desativar conta"}
                            >
                              <Power size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="icon-action"
                              onClick={() => handleResetPassword(user)}
                              aria-label="Resetar senha"
                              title="Gerar senha temporária (reset offline)"
                            >
                              <KeyRound size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="icon-action"
                              onClick={() => handleExportarDados(user.id, user.name)}
                              aria-label={`Exportar dados de ${user.name}`}
                              title="Exportar dados pessoais (LGPD)"
                            >
                              <Download size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="icon-action danger"
                              onClick={() => handleAnonimizar(user)}
                              disabled={!user.isActive && user.email.endsWith("@anonimizado.invalid")}
                              aria-label={`Anonimizar ${user.name}`}
                              title="Anonimizar (remove dados pessoais e mantém o histórico)"
                            >
                              <UserX size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="icon-action danger"
                              onClick={() => handleDeleteUser(user)}
                              disabled={user.role === "ADMIN"}
                              aria-label="Excluir usuário"
                              title={user.role === "ADMIN" ? "Admins não podem ser excluídos" : "Excluir usuário"}
                            >
                              <Trash2 size={16} aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : activeTab === "equipamentos" ? (
            <div className="panel-content admin-equipment-panel">
              <div className="admin-panel-header">
                <div>
                  <h2>Equipamentos</h2>
                  <p>
                    {equipmentItems.length} de {equipmentItems.length}{" "}
                    equipamentos cadastrados
                  </p>
                </div>
              </div>

              <div className="equipment-grid">
                {equipmentItems.map((item) => (
                  <div key={item.id} className="equipment-card">
                    <div className="equipment-image">
                      {item.imagePath ? (
                        <img
                          src={urlDoArquivo(item.imagePath)}
                          alt={item.name}
                          className="pf-s06"
                        />
                      ) : (
                        <span>Imagem</span>
                      )}
                    </div>
                    <div className="equipment-body">
                      <strong>{item.name}</strong>
                      <div className="equipment-meta-row">
                        {item.quantity && item.quantity >= 1 && (
                          <span className="equipment-tag">
                            QTD: {item.quantity}
                          </span>
                        )}
                        <span
                          className={`status-pill ${classeStatus(item.status)}`}
                        >
                          {rotuloStatus(item.status).toUpperCase()}
                        </span>
                        {needsTraining(item) && (
                          <span className="equipment-tag training">TREINO</span>
                        )}
                      </div>
                      <div className="equipment-actions-row">
                        <button
                          type="button"
                          className="ghost-btn small flex-1"
                          onClick={() => openEditEquipment(item)}
                        >
                          <span className="button-icon" aria-hidden="true">
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              xmlns="http://www.w3.org/2000/svg"
                            >
                              <path
                                d="M4 17.25V21h3.75L17.81 10.94l-3.75-3.75L4 17.25Z"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                              <path
                                d="M14.06 4.93994c.39-.39 1.02-.39 1.41 0l2.54 2.54c.39.39.39 1.02 0 1.41l-1.83 1.83-3.75-3.75 1.63-1.63Z"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </span>
                          Editar
                        </button>
                        <button className="ghost-btn small flex-1 danger pf-s07"
                          type="button"
                          onClick={() => handleDeleteEquipment(Number(item.id), item.name)}
                          title="Excluir equipamento"
                        >
                          <span className="button-icon" aria-hidden="true">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2M10 11v6M14 11v6"/>
                            </svg>
                          </span>
                          Excluir
                        </button>
                        <button
                          type="button"
                          className={`ghost-btn small icon-only ${ehManutencao(item.status) ? "play-btn" : "pause-btn"}`}
                          onClick={() => handleGroupPauseClick(item)}
                          title={
                            ehManutencao(item.status)
                              ? "Disponibilizar"
                              : "Pausar para Manutenção"
                          }
                        >
                          {ehManutencao(item.status) ? (
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                            >
                              <path d="M8 5v14l11-7z" />
                            </svg>
                          ) : (
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                            >
                              <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                            </svg>
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
                <div className="add-equipment-card">
                  <button
                    type="button"
                    className="add-equipment-button"
                    onClick={openAddEquipmentModal}
                  >
                    +
                  </button>
                </div>
              </div>
            </div>
          ) : activeTab === "treinamento" ? (
            <div className="panel-content treinamento-panel">
              <div className="admin-panel-header">
                <div>
                  <h2>Treinamento da IA</h2>
                  <p>
                    {documentos.length} documento(s) na base &middot; {totalVetores} bloco(s) indexado(s)
                  </p>
                </div>
              </div>

              <div className="settings-card">
                <h3>Enviar documento</h3>
                <p className="treino-ajuda">
                  A assistente responde a partir destes arquivos. Formatos aceitos:
                  <strong> PDF, DOCX, MD e TXT</strong>. PDF e DOCX passam pela conversão
                  do Docling (Python); MD e TXT são lidos direto.
                </p>
                <input
                  type="file"
                  className="sleek-input"
                  accept=".pdf,.docx,.md,.txt"
                  onChange={handleFileChange}
                />
                <label className="sleek-label" htmlFor="acesso-upload">QUEM PODE CONSULTAR</label>
                <select
                  id="acesso-upload"
                  className="sleek-input"
                  value={acessoUpload}
                  onChange={(e) => setAcessoUpload(e.target.value as NivelAcesso)}
                >
                  {(Object.keys(ROTULOS_ACESSO) as NivelAcesso[]).map((n) => (
                    <option key={n} value={n}>{ROTULOS_ACESSO[n]}</option>
                  ))}
                </select>
                <p className="treino-ajuda">
                  Enviar um arquivo com o mesmo nome de um que já está na base cria uma nova versão
                  e retira a anterior do índice. Tamanho máximo: 50 MB.
                </p>
                <button
                  type="button"
                  className="save-btn"
                  onClick={handleUploadAI}
                  disabled={!file || loadingAI}
                >
                  {loadingAI ? "Processando..." : "Treinar IA"}
                </button>
                {messageAI && (
                  <p className={`treino-msg treino-msg-${msgTypeAI}`}>{messageAI}</p>
                )}
              </div>

              <div className="settings-card">
                <h3>O que a assistente já leu</h3>
                {loadingDocs ? (
                  <p className="treino-ajuda">Carregando documentos...</p>
                ) : documentos.length === 0 ? (
                  <p className="treino-ajuda">
                    Nenhum documento na base. Sem eles a assistente não tem o que
                    responder sobre o laboratório.
                  </p>
                ) : (
                  <ul className="doc-lista">
                    {documentos.map((doc) => (
                      <li key={doc.nome} className="doc-item">
                        <div className="doc-info">
                          <strong>{doc.original || doc.nome}</strong>
                          <span>
                            {doc.versao && doc.versao > 1 ? `versão ${doc.versao} · ` : ""}
                            {formatarTamanho(doc.tamanho)} &middot; {doc.blocos} bloco(s) &middot;{" "}
                            {new Date(doc.modificadoEm).toLocaleDateString("pt-BR")}
                          </span>
                        </div>
                        <select
                          className="sleek-input doc-acesso"
                          value={doc.acesso || "todos"}
                          onChange={(e) => handleAcessoDocumento(doc.nome, e.target.value as NivelAcesso)}
                          aria-label={`Quem pode consultar ${doc.original || doc.nome}`}
                        >
                          {(Object.keys(ROTULOS_ACESSO) as NivelAcesso[]).map((n) => (
                            <option key={n} value={n}>{ROTULOS_ACESSO[n]}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="ghost-btn small danger"
                          onClick={() => handleDeleteDocumento(doc.nome, doc.original || doc.nome)}
                          title="Remover da base de conhecimento"
                        >
                          Remover
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : activeTab === "relatorios" ? (
            <div className="panel-content relatorios-panel">
              <div className="admin-panel-header">
                <div>
                  <h2>Logs e Relatórios</h2>
                  <p>Relatórios básicos do laboratório e trilha de auditoria (RF30/RF07).</p>
                </div>
                <button
                  type="button"
                  className="ghost-btn small"
                  onClick={fetchRelatorios}
                  disabled={loadingRelatorios}
                >
                  {loadingRelatorios ? "Atualizando…" : "Atualizar"}
                </button>
              </div>

              {reportSummary && (
                <>
                  <div className="reports-cards">
                    <div className="report-stat">
                      <span className="report-stat-num">{reportSummary.totalReservas}</span>
                      <span className="report-stat-label">Reservas</span>
                    </div>
                    <div className="report-stat">
                      <span className="report-stat-num">{reportSummary.totalEquipamentos}</span>
                      <span className="report-stat-label">Equipamentos</span>
                    </div>
                    <div className="report-stat">
                      <span className="report-stat-num">{reportSummary.totalUsuarios}</span>
                      <span className="report-stat-label">Usuários</span>
                    </div>
                  </div>

                  <div className="reports-breakdowns">
                    <div className="report-block">
                      <h3>Reservas por status</h3>
                      <ul className="report-list">
                        {reportSummary.reservasPorStatus.map((s) => (
                          <li key={s.status}>
                            <span className={`perfil-status-badge ${s.status}`}>{s.status}</span>
                            <strong>{s.total}</strong>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="report-block">
                      <h3>Usuários por papel</h3>
                      <ul className="report-list">
                        {reportSummary.usuariosPorPapel.map((r) => (
                          <li key={r.papel}>
                            <span>{r.papel}</span>
                            <strong>{r.total}</strong>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="report-block">
                      <h3>Equipamentos mais reservados</h3>
                      <ul className="report-list">
                        {reportSummary.topEquipamentos.length === 0 && (
                          <li><span>Nenhuma reserva ainda.</span></li>
                        )}
                        {reportSummary.topEquipamentos.map((e) => (
                          <li key={e.equipamento}>
                            <span>{e.equipamento}</span>
                            <strong>{e.total}</strong>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </>
              )}

              <h3 className="logs-title">Trilha de auditoria</h3>
              <div className="user-table-wrapper">
                <table className="user-table">
                  <thead>
                    <tr>
                      <th>Data</th>
                      <th>Ação</th>
                      <th>Responsável</th>
                      <th>Alvo</th>
                      <th>Detalhe</th>
                      <th>IP</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="schedule-empty">
                          Nenhum registro de auditoria ainda.
                        </td>
                      </tr>
                    ) : (
                      auditLogs.map((log) => (
                        <tr key={log.id}>
                          <td>{new Date(log.createdAt).toLocaleString("pt-BR")}</td>
                          <td><code className="log-action">{log.action}</code></td>
                          <td>{log.actor}</td>
                          <td>{log.target || "—"}</td>
                          <td>{log.detail || "—"}</td>
                          <td>{log.ip || "—"}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="panel-content settings-panel">
              <div className="settings-card">
                <h3>Dados pessoais</h3>
                <div className="settings-grid">
                  <div className="profile-photo">
                    <span>{userData.name.charAt(0).toUpperCase()}</span>
                  </div>
                  <form className="settings-fields" onSubmit={handleMeusDadosSubmit}>
                    <label>Nome completo</label>
                    <input type="text" value={meuNome} onChange={(e) => setMeuNome(e.target.value)} required />
                    <label>E-mail</label>
                    <input type="email" value={meuEmail} onChange={(e) => setMeuEmail(e.target.value)} required />
                    <label>R.A. (somente leitura)</label>
                    <input type="text" value={userData.ra} readOnly />
                    <button
                      type="submit"
                      className="secondary-btn"
                      disabled={salvandoDados || (meuNome.trim() === userData.name && meuEmail.trim() === userData.email)}
                    >
                      {salvandoDados ? "Salvando..." : "Salvar dados"}
                    </button>
                  </form>
                </div>
                <p className="settings-nota">
                  Para corrigir o R.A., procure um administrador.
                </p>
              </div>

              <div className="settings-card">
                <div className="settings-header">
                  <h3>Trocar senha</h3>
                  <span>Segurança</span>
                </div>
                <form onSubmit={handlePasswordUpdate} className="password-form">
                  <label>Senha atual</label>
                  <CampoSenha
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                  />
                  <label>Nova senha</label>
                  <CampoSenha
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                  />
                  <label>Confirmar nova senha</label>
                  <CampoSenha
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                  <div className="password-help">
                    <span>mín. 8 caracteres</span>
                    <span>1 letra maiúscula</span>
                    <span>1 número</span>
                    <span>1 símbolo especial</span>
                  </div>
                  <button type="submit" className="secondary-btn">
                    Atualizar senha
                  </button>
                </form>
              </div>

              <div className="settings-card">
                <h3>Configurações de Voz (Jarvis Mode)</h3>
                <p className="pf-s08">
                  Escolha qual voz o assistente utilizará para ler notificações e telas. As opções disponíveis dependem do seu navegador e sistema operacional.
                  No padrão, o sistema usa uma voz do próprio computador; as marcadas como "online" enviam o texto lido para um servidor externo.
                </p>
                
                <div className="pf-s09">
                  <label htmlFor="voiceSelect" className="pf-s10">Voz Preferida:</label>
                  <select 
                    id="voiceSelect" 
                    value={selectedVoiceURI} 
                    onChange={handleVoiceChange}
                    className="pf-s11"
                  >
                    <option value="">-- Padrão (voz local) --</option>
                    {voices.map(v => (
                      <option key={v.voiceURI} value={v.voiceURI}>
                        {rotuloDaVoz(v)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="pf-s12">
                  <button 
                    className="primary-btn small" 
                    onClick={() => {
                       const u = new SpeechSynthesisUtterance("Testando a nova voz do assistente Academ AI.");
                       u.lang = 'pt-BR';
                       const selected = voices.find(v => v.voiceURI === selectedVoiceURI) ?? escolherVoz();
                       if (selected) u.voice = selected;
                       window.speechSynthesis.speak(u);
                    }}
                  >
                    Testar Voz
                  </button>
                </div>
              </div>

              {isAdmin && (
                <div className="settings-card">
                  <div className="settings-header">
                    <h3>Regras de reserva</h3>
                    <span>Valem para o formulário e para o chat</span>
                  </div>
                  <form onSubmit={handleSalvarRegras} className="password-form">
                    {CAMPOS_REGRAS.map(({ chave, rotulo, unidade }) => (
                      <React.Fragment key={chave}>
                        <label htmlFor={`regra-${chave}`}>{rotulo} ({unidade})</label>
                        <input
                          id={`regra-${chave}`}
                          type="number"
                          min={0}
                          step={1}
                          required
                          value={regrasForm[chave]}
                          onChange={(e) => setRegrasForm((r) => ({ ...r, [chave]: Number(e.target.value) }))}
                        />
                      </React.Fragment>
                    ))}
                    <button type="submit" className="secondary-btn" disabled={salvandoRegras}>
                      {salvandoRegras ? "Salvando..." : "Salvar regras"}
                    </button>
                  </form>
                </div>
              )}

              {isAdmin && (
                <div className="settings-card">
                  <div className="settings-header">
                    <h3>E-mail de envio</h3>
                    <span>
                      {!configEmail
                        ? "Carregando..."
                        : configEmail.smtp.origem === "painel"
                          ? configEmail.smtp.verificadoEm
                            ? `● Conectado em ${new Date(configEmail.smtp.verificadoEm).toLocaleString("pt-BR")}`
                            : "● Salvo, conexão ainda não confirmada"
                          : configEmail.smtp.origem === "env"
                            ? "● Usando a conta antiga do .env"
                            : "● Sem conta: e-mails só no console"}
                    </span>
                  </div>
                  <p className="treino-ajuda">
                    Os e-mails do sistema saem do <strong>seu e-mail de administrador</strong>, que também recebe as
                    notificações de administrador (novas solicitações, cancelamentos) e as mensagens do formulário de
                    contato. Basta informar a <strong>senha de app</strong> dele: o servidor é descoberto sozinho e nada
                    precisa ser configurado no servidor do AcademAI. A senha fica guardada cifrada e nunca é exibida.
                  </p>
                  {configEmail && (
                    <p className="treino-ajuda">
                      <strong>Conta de envio:</strong> {configEmail.admin.email}
                      {configEmail.sugestao && <> · {configEmail.sugestao.provedor} ({configEmail.sugestao.servidor}:{configEmail.sugestao.porta})</>}
                      <br />
                      Para usar outro e-mail, troque-o em <strong>Dados pessoais</strong>; a conta de envio acompanha.
                    </p>
                  )}
                  {configEmail?.dono && (
                    <p className="treino-msg treino-msg-info">
                      Hoje os e-mails saem de {configEmail.dono.email} ({configEmail.dono.nome}). Ao salvar aqui,
                      passam a sair do seu e-mail.
                    </p>
                  )}
                  {configEmail?.avisos.map((aviso) => (
                    <p key={aviso} className="treino-msg treino-msg-info">{aviso}</p>
                  ))}
                  <form onSubmit={handleSalvarEmail} className="password-form">
                    <label htmlFor="email-senha">Senha de app de {configEmail?.admin.email || "seu e-mail"}</label>
                    <CampoSenha
                      id="email-senha"
                      maxLength={200}
                      autoComplete="new-password"
                      placeholder={
                        configEmail?.senhaDefinida && configEmail.contaEhSua
                          ? "•••••••• já salva (deixe em branco para manter)"
                          : "Ex.: abcd efgh ijkl mnop"
                      }
                      value={emailForm.senha}
                      onChange={(e) => setEmailForm((f) => ({ ...f, senha: e.target.value }))}
                    />
                    {configEmail?.sugestao?.ajuda && <p className="treino-ajuda">{configEmail.sugestao.ajuda}</p>}
                    <label htmlFor="email-remetente-nome">Nome que aparece para quem recebe</label>
                    <input
                      id="email-remetente-nome"
                      type="text"
                      maxLength={80}
                      placeholder="AcademAI"
                      value={emailForm.remetenteNome}
                      onChange={(e) => setEmailForm((f) => ({ ...f, remetenteNome: e.target.value }))}
                    />
                    <button type="button" className="secondary-btn" onClick={() => setMostrarAvancado((v) => !v)} aria-expanded={mostrarAvancado}>
                      {mostrarAvancado ? "Ocultar configuração avançada" : "Configuração avançada"}
                    </button>
                    {mostrarAvancado && (
                      <>
                        <label htmlFor="email-servidor">Servidor de envio (preenchido sozinho para Gmail, Yahoo, iCloud, Zoho e e-mails institucionais no Google ou na Microsoft; se não, peça ao TI)</label>
                        <input
                          id="email-servidor"
                          type="text"
                          maxLength={253}
                          placeholder="smtp.gmail.com"
                          value={emailForm.servidor}
                          onChange={(e) => setEmailForm((f) => ({ ...f, servidor: e.target.value }))}
                        />
                        <label htmlFor="email-porta">Porta</label>
                        <input
                          id="email-porta"
                          type="number"
                          min={1}
                          max={65535}
                          placeholder="587"
                          value={emailForm.porta}
                          onChange={(e) => setEmailForm((f) => ({ ...f, porta: e.target.value }))}
                        />
                        <label htmlFor="email-seguranca">Segurança</label>
                        <select
                          id="email-seguranca"
                          className="pf-s14"
                          value={emailForm.seguranca}
                          onChange={(e) => setEmailForm((f) => ({ ...f, seguranca: e.target.value }))}
                        >
                          <option value="">Automática pela porta</option>
                          <option value="starttls">STARTTLS (porta 587)</option>
                          <option value="ssl">SSL/TLS (porta 465)</option>
                        </select>
                        <label htmlFor="email-url">Endereço do AcademAI usado nos botões dos e-mails (vazio = padrão)</label>
                        <input
                          id="email-url"
                          type="url"
                          maxLength={200}
                          placeholder={configEmail?.efetivo.urlSistema || "http://localhost:5173"}
                          value={emailForm.urlSistema}
                          onChange={(e) => setEmailForm((f) => ({ ...f, urlSistema: e.target.value }))}
                        />
                      </>
                    )}
                    <div className="settings-actions">
                      {configEmail?.config.conta && (
                        <button type="button" className="secondary-btn" onClick={handleRemoverConta} disabled={salvandoEmail}>
                          Desligar envio
                        </button>
                      )}
                      <button type="submit" className="secondary-btn" disabled={salvandoEmail}>
                        {salvandoEmail ? "Conectando..." : "Salvar e conectar"}
                      </button>
                    </div>
                  </form>
                  <form onSubmit={handleTestarEmail} className="password-form">
                    <label htmlFor="email-teste">Enviar e-mail de teste para</label>
                    <input
                      id="email-teste"
                      type="email"
                      required
                      maxLength={254}
                      placeholder="seu.email@instituicao.edu.br"
                      value={emailTeste}
                      onChange={(e) => {
                        emailTesteEditado.current = true;
                        setEmailTeste(e.target.value);
                      }}
                    />
                    <button type="submit" className="secondary-btn" disabled={testandoEmail || !configEmail?.smtp.ativo}>
                      {testandoEmail ? "Enviando..." : "Enviar teste"}
                    </button>
                  </form>
                  {msgEmail && (
                    <p className={`treino-msg treino-msg-${msgEmail.tipo}`} role="status">{msgEmail.texto}</p>
                  )}
                </div>
              )}

              <div className="settings-card">
                <div className="settings-header">
                  <h3>Meus dados</h3>
                  <span>LGPD</span>
                </div>
                <p className="treino-ajuda">
                  Baixe uma cópia dos seus dados pessoais, reservas e notificações. Para corrigir ou
                  eliminar dados, procure o administrador do laboratório.
                </p>
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={() => handleExportarDados(localStorage.getItem("userId") || "", userData.name)}
                >
                  <Download size={16} aria-hidden="true" /> Baixar meus dados
                </button>
              </div>

              {isAdmin && (
                <div className="settings-card">
                  <div className="settings-header">
                    <h3>Feriados e Recessos</h3>
                    <span>Bloqueio de Agenda</span>
                  </div>
                  <form onSubmit={handleAddBlock} className="password-form pf-s13">
                    <label>Data</label>
                    <input
                      type="date"
                      value={blockDateStr}
                      onChange={(e) => setBlockDateStr(e.target.value)}
                      required
                    />
                    <label>Equipamento (Deixe em branco para bloquear o laboratório todo)</label>
                    <select
                      value={blockEquipmentId}
                      onChange={(e) => setBlockEquipmentId(e.target.value)}
                      className="pf-s14"
                    >
                      <option value="" className="pf-s15">-- Todos os Equipamentos (Geral) --</option>
                      {equipmentItems.map(eq => (
                          <option key={eq.id} value={eq.id} className="pf-s15">{eq.name}</option>
                      ))}
                    </select>
                    <label>Motivo (Ex: Feriado Nacional)</label>
                    <input
                      type="text"
                      value={blockReason}
                      onChange={(e) => setBlockReason(e.target.value)}
                      placeholder="Ex: Emenda de feriado..."
                    />
                    <button type="submit" className="secondary-btn pf-s16">
                      Bloquear Data
                    </button>
                  </form>

                  <h4>Datas Bloqueadas Ativas</h4>
                  <div className="pf-s17">
                    {blockedDates.length === 0 ? (
                      <p className="pf-s18">Nenhuma data bloqueada.</p>
                    ) : (
                      blockedDates.map(block => (
                        <div key={block.id} className="pf-s19">
                          <div>
                            <strong className="pf-s20">{block.date.split('-').reverse().join('/')}</strong>
                            <span className="pf-s21">
                              {block.equipment ? `Apenas: ${block.equipment.name}` : 'Bloqueio Geral (Todos)'} 
                              {block.reason ? ` - ${block.reason}` : ''}
                            </span>
                          </div>
                          <button type="button" onClick={() => handleRemoveBlock(block.id)} className="ghost-btn danger small">
                            Remover
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Modal de Detalhes do Agendamento */}
      <AppointmentDetailsModal
        appointment={selectedAppointment}
        onClose={() => setSelectedAppointment(null)}
      />

      <EditUserModal
        mostrarEscopo={editingUser?.role === "PROFESSOR"}
        modelos={equipmentItems.map((eq) => eq.name)}
        editEscopo={editEscopo}
        setEditEscopo={setEditEscopo}
        open={isEditModalOpen}
        editingUser={editingUser}
        editName={editName}
        setEditName={setEditName}
        editEmail={editEmail}
        setEditEmail={setEditEmail}
        editRa={editRa}
        setEditRa={setEditRa}
        editTrainings={editTrainings}
        setEditTrainings={setEditTrainings}
        trainingModules={trainingModules}
        onClose={closeEditModal}
        onSubmit={handleEditUserSubmit}
        onDelete={handleDeleteUser}
      />

      <EditEquipmentModal
        open={isEditEquipmentModalOpen}
        editingEquipment={editingEquipment}
        name={editEquipmentName}
        setName={setEditEquipmentName}
        specs={editEquipmentSpecs}
        setSpecs={setEditEquipmentSpecs}
        description={editEquipmentDescription}
        setDescription={setEditEquipmentDescription}
        quantity={editEquipmentQuantity}
        setQuantity={setEditEquipmentQuantity}
        status={editEquipmentStatus}
        setStatus={setEditEquipmentStatus}
        requiresTraining={editEquipmentRequiresTraining}
        setRequiresTraining={setEditEquipmentRequiresTraining}
        onClose={closeEditEquipmentModal}
        onSubmit={handleEditEquipmentSubmit}
      />

      {isAddEquipmentModalOpen && (
        <div className="modal-overlay" onClick={closeAddEquipmentModal}>
          <div className="modal-card edit-user-modal pf-s29"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h3
                  className="pf-s30"
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="12" y1="5" x2="12" y2="19"></line>
                    <line x1="5" y1="12" x2="19" y2="12"></line>
                  </svg>
                  Novo equipamento
                </h3>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={closeAddEquipmentModal}
              >
                ×
              </button>
            </div>
            <form
              className="edit-user-form"
              onSubmit={handleAddEquipmentSubmit}
            >
              {/* Image upload */}
              <div className="form-group">
                <label className="sleek-label">IMAGEM DO EQUIPAMENTO</label>
                <div className="image-upload-zone pf-s37"
                  onClick={() =>
                    document
                      .getElementById("add-equipment-image-input")
                      ?.click()
                  }
                >
                  {addEquipmentImagePreview ? (
                    <img
                      src={addEquipmentImagePreview}
                      alt="Preview"
                      className="pf-s38"
                    />
                  ) : (
                    <span
                      className="pf-s39"
                    >
                      <span
                        className="pf-s40"
                      ></span>
                      Clique para enviar uma imagem
                    </span>
                  )}
                  <input
                    id="add-equipment-image-input"
                    type="file"
                    accept="image/*"
                    className="pf-s41"
                    onChange={handleAddEquipmentImageChange}
                  />
                </div>
              </div>

              <div className="form-group">
                <label className="sleek-label">NOME DO EQUIPAMENTO</label>
                <input
                  type="text"
                  className="sleek-input"
                  value={addEquipmentName}
                  onChange={(e) => setAddEquipmentName(e.target.value)}
                  placeholder="Ex.: Impressora 3D Prusa MK4"
                  required
                />
              </div>

              <div className="form-group">
                <label className="sleek-label">ESPECIFICAÇÕES</label>
                <input
                  type="text"
                  className="sleek-input"
                  value={addEquipmentSpecs}
                  onChange={(e) => setAddEquipmentSpecs(e.target.value)}
                  placeholder="Ex.: FDM · 250×210×220mm · PLA/PETG"
                />
              </div>

              <div className="form-group">
                <label className="sleek-label">DESCRIÇÃO</label>
                <textarea className="sleek-input pf-s33"
                  value={addEquipmentDescription}
                  onChange={(e) => setAddEquipmentDescription(e.target.value)}
                  placeholder="Descrição resumida do equipamento e seu uso."
                />
              </div>

              <div className="form-row">
                <div className="form-group flex-1">
                  <label className="sleek-label">QUANTIDADE DISPONÍVEL</label>
                  <input
                    type="number"
                    className="sleek-input"
                    value={addEquipmentQuantity}
                    onChange={(e) =>
                      setAddEquipmentQuantity(parseInt(e.target.value) || 1)
                    }
                    min="1"
                  />
                </div>
                <div className="form-group flex-1">
                  <label className="sleek-label">
                    TREINAMENTO OBRIGATÓRIO?
                  </label>
                  <div
                    className="pf-s35"
                  >
                    <label
                      className="pf-s36"
                    >
                      <input
                        type="radio"
                        name="add-training"
                        checked={addEquipmentRequiresTraining}
                        onChange={() => setAddEquipmentRequiresTraining(true)}
                      />
                      <span>Sim</span>
                    </label>
                    <label
                      className="pf-s36"
                    >
                      <input
                        type="radio"
                        name="add-training"
                        checked={!addEquipmentRequiresTraining}
                        onChange={() => setAddEquipmentRequiresTraining(false)}
                      />
                      <span>Não</span>
                    </label>
                  </div>
                </div>
              </div>

              <div className="form-group">
                <label className="sleek-label">STATUS ATUAL</label>
                <div className="status-radio-group">
                  {OPCOES_STATUS.map(({ valor, rotulo }) => ({ value: valor, label: rotulo.toUpperCase() })).map((opt) => (
                    <label
                      key={opt.value}
                      className={`status-radio-pill ${addEquipmentStatus === opt.value ? "selected-" + classeStatus(opt.value) : ""} pf-s34`}
                    >
                      <input
                        type="radio"
                        name="add-status"
                        value={opt.value}
                        checked={addEquipmentStatus === opt.value}
                        onChange={() => setAddEquipmentStatus(opt.value)}
                        className="pf-s41"
                      />
                      <span className="status-radio-dot" />
                      {opt.label}
                    </label>
                  ))}
                </div>
              </div>

              <hr className="divider pf-s31" />

              <div className="modal-actions-footer">
                <div className="right-actions">
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={closeAddEquipmentModal}
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className="secondary-btn pf-s32"
                  >
                    Adicionar
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {pauseModalGroup && (
        <div className="modal-overlay" onClick={() => setPauseModalGroup(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3>Alterar Status: {pauseModalGroup.name}</h3>
                <p>
                  Este equipamento possui múltiplas unidades. Escolha qual
                  deseja alterar.
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setPauseModalGroup(null)}
              >
                ×
              </button>
            </div>

            <div
              className="equipment-unit-list pf-s42"
            >
              {pauseModalGroup.items?.map((unit) => (
                <div
                  key={unit.id}
                  className="pf-s43"
                >
                  <div>
                    <div className="pf-s44">
                      {unit.name}
                    </div>
                    <div
                      className="pf-s45"
                    >
                      Status: {rotuloStatus(unit.status)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`ghost-btn small icon-only ${ehManutencao(unit.status) ? "play-btn" : "pause-btn"}`}
                    onClick={() => handleToggleStatus(unit)}
                    title={
                      ehManutencao(unit.status)
                        ? "Disponibilizar"
                        : "Pausar para Manutenção"
                    }
                  >
                    {ehManutencao(unit.status) ? (
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                      >
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    ) : (
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                      >
                        <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                      </svg>
                    )}
                  </button>
                </div>
              ))}
            </div>

            <div className="modal-actions">
              <button
                type="button"
                className="ghost-btn"
                onClick={() => setPauseModalGroup(null)}
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Perfil;
