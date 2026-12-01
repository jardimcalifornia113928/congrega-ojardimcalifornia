'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Bus,
  CheckCircle2,
  Download,
  FileImage,
  FileText,
  HeartHandshake,
  Loader2,
  MessageCircle,
  Pencil,
  Plus,
  Printer,
  Receipt,
  Search,
  Settings2,
  Trash2,
  Upload,
  UserPlus,
  Users,
  Wallet,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { db } from '@/lib/firebase';
import { useAuth } from '@/components/auth-provider';
import { handleFirestoreError, OperationType } from '@/lib/firebase-utils';
import { cpfMask, isValidCPF } from '@/lib/utils';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  deleteDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  setDoc,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { toast } from 'sonner';
import type {
  BusArrangement,
  BusDeposit,
  BusDonation,
  BusParticipant,
  BusPayment,
  BusPaymentMethod,
  BusRefund,
  BusTransfer,
  CongregationSettings,
  Group,
  Publisher,
  UserData,
} from '@/lib/types';
import {
  computeHands,
  createId,
  formatBRL,
  formatDateBR,
  formatDateTimeBR,
  generateAuthCode,
  nextReceiptNo,
  parseDateOnly,
  participantBalance,
  participantDue,
  participantPaid,
  participantStatus,
  PAYMENT_METHOD_LABEL,
  type ReceiptPrefix,
  suggestSeatPrice,
  summarize,
  type HandsEntry,
} from '@/lib/bus-utils';
import {
  busReceiptFileName,
  generateBusReceiptPDF,
  type BusReceiptData,
  type BusReceiptKind,
} from '@/print/services/bus-receipt-pdf-generator';
import {
  busPassengerListFileName,
  generateBusPassengerListPDF,
  type BusPassengerListData,
} from '@/print/services/bus-passenger-list-pdf-generator';
import { downloadPDF, openPDFForPrint } from '@/print/utils/pdf-print';

// ===== Helpers locais =====

const fullName = (p: Publisher): string =>
  [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ').trim();

/** Compara nomes ignorando acento, caixa e pontuação. */
const normalizeName = (value?: string): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .replace(/\s+/g, ' ');

type LoginLike = { uid?: string; displayName?: string | null; email?: string | null };

/** Liga o login do Google ao publicador designado pelo nome, sem depender da coleção users. */
const loginMatchesPublisher = (login: LoginLike, publisher: Publisher): boolean => {
  const full = normalizeName(fullName(publisher));
  const first = normalizeName(publisher.firstName);
  const last = normalizeName(publisher.lastName);
  const display = normalizeName(login.displayName || '');
  const emailPrefix = normalizeName((login.email || '').split('@')[0]);
  if (!display && !emailPrefix) return false;
  if (full && (display === full || emailPrefix === full)) return true;
  if (first && last && display.includes(first) && display.includes(last)) return true;
  if (first && emailPrefix.includes(first) && (!last || emailPrefix.includes(last))) return true;
  // Alguns logins do Google mostram só o primeiro nome ou um e-mail do tipo
  // richard.silva@..., sem o sobrenome do cadastro. Nesses casos o primeiro
  // nome já é suficiente para ligar o login ao designado.
  const firstToken = first.split(' ')[0];
  if (firstToken.length >= 4) {
    const displayStarts = display === firstToken || display.startsWith(`${firstToken} `);
    const emailStarts =
      emailPrefix === firstToken ||
      emailPrefix.startsWith(`${firstToken}.`) ||
      emailPrefix.startsWith(`${firstToken}_`) ||
      emailPrefix.startsWith(`${firstToken}-`);
    if (displayStarts || emailStarts) return true;
  }
  return false;
};

const findPublisherLogin = (publisher: Publisher, users: UserData[]): UserData | undefined =>
  users.find((u) => loginMatchesPublisher(u, publisher));

/**
 * Converte "1.234,56", "1234.56" ou "1234" em número.
 * Ponto sozinho pode ser milhar ("1.320") ou decimal ("1320.50"): só é decimal
 * quando sobram uma ou duas casas depois dele.
 */
const parseMoney = (raw: string): number => {
  const value = String(raw ?? '').trim();
  if (!value) return NaN;
  let digits = value.replace(/[^\d,.-]/g, '');
  const lastComma = digits.lastIndexOf(',');
  const lastDot = digits.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    digits =
      lastComma > lastDot
        ? digits.replace(/\./g, '').replace(',', '.')
        : digits.replace(/,/g, '');
  } else if (lastComma >= 0) {
    const decimals = digits.length - lastComma - 1;
    digits =
      decimals === 3
        ? digits.replace(/,/g, '')
        : digits.replace(',', '.');
  } else if (lastDot >= 0) {
    const decimals = digits.length - lastDot - 1;
    if (decimals === 3 || decimals === 0) digits = digits.replace(/\./g, '');
  }
  const number = Number(digits);
  return Number.isFinite(number) ? number : NaN;
};

/**
 * Máscara de reais para o campo de valor: 1234,5 => 1.234,5.
 * O ponto digitado depois do milhar não vira decimal: só existe decimal quando
 * sobram uma ou duas casas depois do último separador (`1.320,5`), ou quando o
 * usuário acabou de digitar o próprio separador (`1.320,`).
 */
const formatMoneyInput = (raw: string): string => {
  const value = String(raw ?? '').replace(/[^\d,.]/g, '');
  if (!value) return '';
  const separator = Math.max(value.lastIndexOf(','), value.lastIndexOf('.'));
  const trailing = separator >= 0 ? value.slice(separator + 1).replace(/\D/g, '') : '';
  const decimalChars = /[.,]$/.test(value) ? 0 : trailing.length;
  const hasDecimal = separator >= 0 && decimalChars > 0 && decimalChars <= 2;
  const integer = (hasDecimal ? value.slice(0, separator) : value)
    .replace(/\D/g, '')
    .replace(/^0+(?=\d)/, '');
  const decimals = hasDecimal ? trailing.slice(0, 2) : '';
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  if (hasDecimal) return `${grouped},${decimals}`;
  // Separador recém-digitado (ainda sem casas): mantém para o usuário continuar.
  return /[.,]$/.test(value) ? `${grouped},` : grouped;
};

/** Único login com permissão para apagar um arranjo inteiro. */
const OWNER_EMAIL = 'mariomarciofranco@gmail.com';

const KIND_LABEL: Record<BusReceiptKind, string> = {
  PAG: 'Pagamento',
  DON: 'Donativo',
  REP: 'Repasse',
  DEP: 'Depósito',
  DEV: 'Devolução',
};

/** Chaves usadas na aba Designação de Publicadores (formato "<Título>::<Item>") */
const BUS_TEAM_ROLES = [
  { key: 'Arranjo de ônibus::Super. de ônibus', label: 'Super. de ônibus' },
  { key: 'Arranjo de ônibus::Assistente', label: 'Assistente' },
  { key: 'Arranjo de ônibus::Capitão', label: 'Capitão' },
] as const;

type BusEventType = 'assembleia' | 'congresso';
type PassengerListFilter = 'paid' | 'unpaid' | 'all';

const EVENT_TITLE: Record<BusEventType, string> = {
  assembleia: 'Assembleia de Circuito',
  congresso: 'Congresso',
};

const LIST_FILTER_LABEL: Record<PassengerListFilter, string> = {
  paid: 'Quem pagou',
  unpaid: 'Não pagou / em aberto',
  all: 'Todos os passageiros',
};

/** new Date('YYYY-MM-DD') é interpretado como UTC e pode mostrar o dia anterior no Brasil. */
const parseLocalDate = (iso: string): Date => parseDateOnly(iso);

/** Data de hoje no fuso local: toISOString() pode devolver o dia seguinte à noite. */
const todayLocalISO = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const formatDayBR = (iso: string): string => {
  const date = parseLocalDate(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('pt-BR');
};

/** Arranjos antigos sem eventType são inferidos pelo título. */
const eventTypeOf = (arrangement?: BusArrangement | null): BusEventType =>
  arrangement?.eventType === 'congresso' ||
  (!arrangement?.eventType && arrangement?.title?.toLowerCase().includes('congresso'))
    ? 'congresso'
    : 'assembleia';

/** Uma lista por dia; no congresso a data informada no arranjo é a sexta-feira. */
const passengerListDays = (arrangement: BusArrangement) => {
  if (eventTypeOf(arrangement) === 'assembleia') {
    return [{ label: EVENT_TITLE.assembleia, date: formatDayBR(arrangement.date) }];
  }
  const friday = parseLocalDate(arrangement.date);
  if (Number.isNaN(friday.getTime())) {
    return [{ label: EVENT_TITLE.congresso, date: formatDayBR(arrangement.date) }];
  }
  return ['Sexta-feira', 'Sábado', 'Domingo'].map((label, index) => {
    const day = new Date(friday);
    day.setDate(day.getDate() + index);
    const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    return { label, date: formatDayBR(iso) };
  });
};

const STATUS_STYLE: Record<string, string> = {
  quitado: 'bg-emerald-500/10 text-emerald-400',
  parcial: 'bg-amber-500/10 text-amber-400',
  aberto: 'bg-slate-500/10 text-[#94A3B8]',
  credito: 'bg-sky-500/10 text-sky-400',
};

const STATUS_LABEL: Record<string, string> = {
  quitado: 'Quitado',
  parcial: 'Parcial',
  aberto: 'Em aberto',
  credito: 'Crédito',
};

const compressImage = (file: File, maxSize = 1200, quality = 0.7): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Não foi possível processar a imagem'));
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('Imagem inválida'));
      img.src = String(reader.result);
    };
    reader.onerror = () => reject(new Error('Falha ao ler o arquivo'));
    reader.readAsDataURL(file);
  });

interface LedgerEntry {
  kind: BusReceiptKind;
  receiptNo: string;
  authCode: string;
  date: string;
  amount: number;
  person: string;
  participantId?: string;
  paymentId?: string;
  donationId?: string;
  refundId?: string;
  transferId?: string;
  depositId?: string;
  canceled?: boolean;
}

/** Campo de CPF com máscara: só grava quando o valor está completo e válido. */
function CpfField({
  value,
  disabled,
  onCommit,
}: {
  value?: string;
  disabled?: boolean;
  onCommit: (cpf: string) => void;
}) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);

  const commit = () => {
    const digits = draft.replace(/\D/g, '');
    if (!digits) {
      if (draft !== (value ?? '')) onCommit('');
      return;
    }
    if (digits.length !== 11) {
      toast.error('CPF incompleto.');
      setDraft(value ?? '');
      return;
    }
    if (!isValidCPF(draft)) {
      toast.error('CPF inválido.');
      setDraft(value ?? '');
      return;
    }
    if (draft !== (value ?? '')) onCommit(draft);
  };

  return (
    <Input
      value={draft}
      onChange={(event) => setDraft(cpfMask(event.target.value))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
      disabled={disabled}
      placeholder="000.000.000-00"
      inputMode="numeric"
      className="h-7 w-32 border-[#1E293B] bg-[#0B1220] px-2 text-[11px] text-white disabled:opacity-60"
    />
  );
}

export function BusArrangementView() {
  const { user, isAdmin } = useAuth();

  const [arrangements, setArrangements] = useState<BusArrangement[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deposits, setDeposits] = useState<BusDeposit[]>([]);
  const [publishers, setPublishers] = useState<Publisher[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [appUsers, setAppUsers] = useState<UserData[]>([]);
  const [settings, setSettings] = useState<Partial<CongregationSettings>>({});

  const [tab, setTab] = useState<'participants' | 'payments' | 'cash'>('participants');
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('');

  const [saving, setSaving] = useState(false);

  // Diálogos
  const [arrangementDialog, setArrangementDialog] = useState<{ open: boolean; edit: BusArrangement | null }>({
    open: false,
    edit: null,
  });
  const [form, setForm] = useState({
    eventType: 'assembleia' as BusEventType,
    date: '',
    seats: 44,
    busTotal: 0,
    seatPrice: 0,
    collectorId: '',
    depositorId: '',
  });

  const [avulsoOpen, setAvulsoOpen] = useState(false);
  const [avulsoForm, setAvulsoForm] = useState({ name: '', phone: '', cpf: '' });

  const [paymentTarget, setPaymentTarget] = useState<BusParticipant | null>(null);
  const [payForm, setPayForm] = useState<{ amount: string; method: BusPaymentMethod; receivedById: string }>({
    amount: '',
    method: 'dinheiro',
    receivedById: '',
  });
  const [paymentsTarget, setPaymentsTarget] = useState<BusParticipant | null>(null);
  const [removePaymentId, setRemovePaymentId] = useState<string | null>(null);
  const [listFilter, setListFilter] = useState<PassengerListFilter>('paid');

  // Donativo: lançamento livre, sem vínculo com assento nem saldo de passageiro.
  const [donationOpen, setDonationOpen] = useState(false);
  const [donationForm, setDonationForm] = useState<{
    amount: string;
    method: BusPaymentMethod;
    receivedById: string;
    donorName: string;
  }>({ amount: '', method: 'dinheiro', receivedById: '', donorName: '' });
  const [donationToRemove, setDonationToRemove] = useState<string | null>(null);
  const [transferToCancel, setTransferToCancel] = useState<string | null>(null);

  const [desistTarget, setDesistTarget] = useState<BusParticipant | null>(null);
  const [reactivateTarget, setReactivateTarget] = useState<BusParticipant | null>(null);

  const [depositOpen, setDepositOpen] = useState(false);
  const [depositEdit, setDepositEdit] = useState<{ id: string; receiptNo: string; amount: string } | null>(
    null,
  );
  const [depForm, setDepForm] = useState<{ bankRef: string; photo: string; processing: boolean }>({
    bankRef: '',
    photo: '',
    processing: false,
  });

  const [receipt, setReceipt] = useState<BusReceiptData | null>(null);
  const [photoView, setPhotoView] = useState<string | null>(null);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);

  // ===== Carregamentos =====

  useEffect(() => {
    if (!user) return;
    const unsub = onSnapshot(
      collection(db, 'bus_arrangements'),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as BusArrangement))
          .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        setArrangements(list);
        setSelectedId((current) => current ?? list[0]?.id ?? null);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'bus_arrangements');
        toast.error('Não foi possível ler os arranjos. Verifique as regras do Firestore.', { duration: 8000 });
      },
    );
    return () => unsub();
  }, [user]);

  useEffect(() => {
    if (!user || !selectedId) {
      setDeposits([]);
      return;
    }
    const q = query(collection(db, 'bus_deposits'), where('arrangementId', '==', selectedId));
    const unsub = onSnapshot(
      q,
      (snap) => setDeposits(snap.docs.map((d) => ({ id: d.id, ...d.data() } as BusDeposit))),
      (error) => handleFirestoreError(error, OperationType.LIST, 'bus_deposits'),
    );
    return () => unsub();
  }, [user, selectedId]);

  useEffect(() => {
    if (!user) return;
    const unsubP = onSnapshot(collection(db, 'publishers'), (snap) =>
      setPublishers(snap.docs.map((d) => ({ id: d.id, ...d.data() } as Publisher))),
    );
    const unsubG = onSnapshot(collection(db, 'groups'), (snap) =>
      setGroups(snap.docs.map((d) => ({ id: d.id, ...d.data() } as Group))),
    );
    const unsubU = onSnapshot(collection(db, 'users'), (snap) =>
      setAppUsers(snap.docs.map((d) => ({ ...(d.data() as UserData), uid: d.id }))),
    );
    return () => {
      unsubP();
      unsubG();
      unsubU();
    };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'settings', `congregation_${user.uid}`));
        if (snap.exists()) setSettings(snap.data() as Partial<CongregationSettings>);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, 'settings');
      }
    })();
  }, [user]);

  const selected = useMemo(
    () => arrangements.find((a) => a.id === selectedId) ?? null,
    [arrangements, selectedId],
  );

  const summary = useMemo(() => (selected ? summarize(selected, deposits) : null), [selected, deposits]);

  const groupName = useCallback(
    (groupId?: string) => groups.find((g) => g.id === groupId)?.name ?? '',
    [groups],
  );

  const userName = useCallback(
    (uid?: string) => {
      const found = appUsers.find((u) => u.uid === uid);
      return found?.displayName || found?.email || '';
    },
    [appUsers],
  );

  // Nome de quem está com o dinheiro: usa a coleção users e, enquanto ela carrega,
  // o próprio usuário logado (evita gravar "Sem nome" ou "Depositante").
  const nameOf = useCallback(
    (uid?: string) => {
      if (!uid) return '';
      return userName(uid) || (uid === user?.uid ? user?.displayName || user?.email || '' : '');
    },
    [userName, user],
  );

  /** Nome salvo pode vir de versão antiga com "Sem nome"/"Depositante" */
  const displayPerson = useCallback(
    (saved: string | undefined, uid: string | undefined) => {
      const fallback = ['', 'Sem nome', 'Depositante', 'Responsável'];
      return saved && !fallback.includes(saved) ? saved : nameOf(uid) || saved || '—';
    },
    [nameOf],
  );

  const hands = useMemo(
    () => (selected ? computeHands(selected, deposits, nameOf) : []),
    [selected, deposits, nameOf],
  );

  /** Equipe lida das designações de Publicadores, sem gravar no arranjo. */
  const busTeam = useMemo(
    () =>
      BUS_TEAM_ROLES.map((role) => ({
        ...role,
        names: publishers
          .filter((p) => p.designations?.includes(role.key))
          .map((p) => fullName(p))
          .filter(Boolean),
      })),
    [publishers],
  );

  /** Quem recebe = Assistente; quem deposita = Super. de ônibus. */
  const responsibleOptions = useMemo(() => {
    const optionsFor = (key: string) =>
      publishers
        .filter((p) => p.designations?.includes(key))
        .map((p) => {
          const name = fullName(p);
          // Login com o mesmo nome => usar o uid, para a permissão de edição funcionar.
          const match = findPublisherLogin(p, appUsers);
          return { id: match?.uid || p.id, name: name || match?.displayName || '', publisher: p };
        })
        .filter((option) => option.name);

    return {
      collector: optionsFor('Arranjo de ônibus::Assistente'),
      depositor: optionsFor('Arranjo de ônibus::Super. de ônibus'),
    };
  }, [publishers, appUsers]);

  const responsibleName = useCallback(
    (id?: string) =>
      [...responsibleOptions.collector, ...responsibleOptions.depositor].find(
        (option) => option.id === id,
      )?.name || '',
    [responsibleOptions],
  );

  /** Assistente e Super. de ônibus podem receber — os dois aparecem no recibo. */
  const receiverOptions = useMemo(() => {
    const options = [...responsibleOptions.collector, ...responsibleOptions.depositor].map(
      (option) => ({ id: option.id, name: option.name }),
    );
    const seen = new Set<string>();
    const unique = options.filter((option) => {
      if (seen.has(option.id)) return false;
      seen.add(option.id);
      return true;
    });
    if (selected?.collectorId && !unique.some((o) => o.id === selected.collectorId)) {
      unique.unshift({
        id: selected.collectorId,
        name: selected.collectorName || userName(selected.collectorId) || 'Assistente',
      });
    }
    if (selected?.depositorId && !unique.some((o) => o.id === selected.depositorId)) {
      unique.push({
        id: selected.depositorId,
        name: selected.depositorName || userName(selected.depositorId) || 'Super. de ônibus',
      });
    }
    return unique;
  }, [responsibleOptions, selected, userName]);

  /** Nome que vai para o recibo: prioridade para o designado escolhido. */
  const receiverName = useCallback(
    (id?: string) =>
      responsibleName(id) ||
      nameOf(id) ||
      (id && id === user?.uid ? user?.displayName || user?.email || '' : '') ||
      '',
    [nameOf, responsibleName, user],
  );

  /**
   * Uids dos designados com login. Também inclui o usuário atual pelo nome do
   * Google, caso a leitura de `users` esteja bloqueada pelas regras do Firestore.
   */
  const managerUids = useMemo(() => {
    const designated = [...responsibleOptions.collector, ...responsibleOptions.depositor];
    const ids = new Set<string>(designated.map((option) => option.id));
    if (user) {
      if (designated.some((option) => loginMatchesPublisher(user, option.publisher))) {
        ids.add(user.uid);
      }
    }
    appUsers.forEach((u) => {
      if (designated.some((option) => loginMatchesPublisher(u, option.publisher))) ids.add(u.uid);
    });
    return Array.from(ids);
  }, [appUsers, responsibleOptions, user]);

  // Designados podem editar qualquer arranjo e criar novos, mesmo que o arranjo
  // antigo tenha gravado o id do publicador em vez do uid do login.
  const canCreate = Boolean(user && (isAdmin || managerUids.includes(user.uid)));
  const canEdit = Boolean(
    selected &&
      user &&
      (isAdmin || managerUids.includes(user.uid) || (selected.managers ?? []).includes(user.uid)),
  );

  // CPF é dado sensível: só admin e designados do ônibus veem/editam.
  const canSeeCpf = Boolean(user && (isAdmin || managerUids.includes(user.uid)));

  // Mesmo sendo admin, só o dono do app vê e usa a exclusão de arranjos.
  const canDelete = Boolean(
    selected && user && (user.email || '').toLowerCase() === OWNER_EMAIL,
  );

  // Arranjos antigos foram gravados com o id do publicador em `managers`, sem
  // `managerUids`, então as regras novas não reconhecem o login dos designados.
  // O admin sincroniza esses documentos uma vez, automaticamente, ao abrir a tela.
  const syncedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!isAdmin || !managerUids.length) return;
    const missing = arrangements.filter(
      (arrangement) =>
        (!Array.isArray(arrangement.managerUids) || arrangement.managerUids.length === 0) &&
        !syncedRef.current.has(arrangement.id),
    );
    if (!missing.length) return;
    missing.forEach((arrangement) => syncedRef.current.add(arrangement.id));
    Promise.all(
      missing.map((arrangement) =>
        updateDoc(doc(db, 'bus_arrangements', arrangement.id), {
          managerUids,
          updatedAt: new Date().toISOString(),
        }),
      ),
    ).catch((error) => {
      missing.forEach((arrangement) => syncedRef.current.delete(arrangement.id));
      handleFirestoreError(error, OperationType.UPDATE, 'bus_arrangements');
    });
  }, [arrangements, isAdmin, managerUids]);

  const removeArrangement = useCallback(async () => {
    if (!selected || !canDelete || deleting) return;
    if (deleteConfirm.trim().toUpperCase() !== 'EXCLUIR') {
      toast.error('Digite EXCLUIR para confirmar.');
      return;
    }
    setDeleting(true);
    try {
      const targetId = selected.id;
      const depSnap = await getDocs(
        query(collection(db, 'bus_deposits'), where('arrangementId', '==', targetId)),
      );

      // Fotos primeiro: o acesso à subcoleção depende do depósito existir.
      await Promise.all(
        depSnap.docs.map((d) => deleteDoc(doc(db, 'bus_deposits', d.id, 'photo', 'receipt'))),
      );
      await Promise.all(depSnap.docs.map((d) => deleteDoc(doc(db, 'bus_deposits', d.id))));
      await deleteDoc(doc(db, 'bus_arrangements', targetId));

      setSelectedId(arrangements.find((a) => a.id !== targetId)?.id ?? null);
      setDeleteOpen(false);
      setDeleteConfirm('');
      toast.success(
        `Arranjo excluído junto com ${depSnap.docs.length} depósito(s) e seus comprovantes.`,
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, 'bus_arrangements');
      toast.error('Não foi possível excluir. Verifique as regras do Firestore.', { duration: 8000 });
    } finally {
      setDeleting(false);
    }
  }, [arrangements, canDelete, deleteConfirm, deleting, selected]);

  // ===== Persistência =====

  const saveArrangement = useCallback(
    async (patch: Partial<BusArrangement>) => {
      if (!selected) return;
      setSaving(true);
      try {
        await updateDoc(doc(db, 'bus_arrangements', selected.id), {
          ...patch,
          managerUids,
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, 'bus_arrangements');
        toast.error('Não foi possível salvar. Você é um dos responsáveis deste arranjo?', { duration: 8000 });
        throw error;
      } finally {
        setSaving(false);
      }
    },
    [managerUids, selected],
  );

  /**
   * Reserva o sequencial do recibo dentro de uma transação: lê os contadores
   * atuais e grava o próximo número antes de qualquer outra escrita. Sem isso,
   * duas operações simultâneas poderiam emitir o mesmo recibo.
   */
  const reserveReceiptNo = useCallback(
    async (prefix: ReceiptPrefix): Promise<string> => {
      if (!selected) throw new Error('Nenhum arranjo selecionado.');
      const ref = doc(db, 'bus_arrangements', selected.id);
      return runTransaction(db, async (transaction) => {
        const snap = await transaction.get(ref);
        if (!snap.exists()) throw new Error('Arranjo não encontrado.');
        const { receiptNo, counters } = nextReceiptNo(
          (snap.data() as BusArrangement).counters,
          prefix,
        );
        transaction.update(ref, { counters, updatedAt: new Date().toISOString() });
        return receiptNo;
      });
    },
    [selected],
  );

  const openNewArrangement = () => {
    setForm({
      eventType: 'assembleia',
      date: todayLocalISO(),
      seats: 44,
      busTotal: 0,
      seatPrice: 0,
      collectorId: '',
      depositorId: '',
    });
    setArrangementDialog({ open: true, edit: null });
  };

  const openEditArrangement = () => {
    if (!selected) return;
    setForm({
      eventType: eventTypeOf(selected),
      date: selected.date?.slice(0, 10) ?? '',
      seats: selected.seats,
      busTotal: selected.busTotal,
      seatPrice: selected.seatPrice,
      collectorId: responsibleOptions.collector.some((o) => o.id === selected.collectorId)
        ? (selected.collectorId as string)
        : '',
      depositorId: responsibleOptions.depositor.some((o) => o.id === selected.depositorId)
        ? (selected.depositorId as string)
        : '',
    });
    setArrangementDialog({ open: true, edit: selected });
  };

  const submitArrangement = async () => {
    if (!form.date) {
      toast.error('Informe a data do arranjo.');
      return;
    }
    if (!form.seats || form.seats <= 0) {
      toast.error('Informe a quantidade de assentos.');
      return;
    }
    if (!responsibleOptions.collector.length) {
      toast.error('Designe um Assistente em Publicadores > Designação > Arranjo de ônibus.');
      return;
    }
    if (!responsibleOptions.depositor.length) {
      toast.error('Designe um Super. de ônibus em Publicadores > Designação > Arranjo de ônibus.');
      return;
    }
    if (!form.collectorId || !form.depositorId) {
      toast.error('Escolha quem recebe e quem deposita entre os designados.');
      return;
    }
    if (form.collectorId === form.depositorId) {
      toast.error('Quem recebe e quem deposita devem ser pessoas diferentes.');
      return;
    }
    const managers = [form.collectorId, form.depositorId];

    setSaving(true);
    try {
      const payload = {
        title: EVENT_TITLE[form.eventType],
        eventType: form.eventType,
        date: form.date || todayLocalISO(),
        seats: Number(form.seats),
        busTotal: Number(form.busTotal) || 0,
        seatPrice: Number(form.seatPrice) || 0,
        collectorId: form.collectorId,
        collectorName: responsibleName(form.collectorId),
        depositorId: form.depositorId,
        depositorName: responsibleName(form.depositorId),
        managers,
        managerUids,
        status: 'aberto' as const,
        updatedAt: new Date().toISOString(),
      };

      if (arrangementDialog.edit) {
        await updateDoc(doc(db, 'bus_arrangements', arrangementDialog.edit.id), payload);
        toast.success('Arranjo atualizado.');
      } else {
        const ref = await addDoc(collection(db, 'bus_arrangements'), {
          ...payload,
          participants: [],
          transfers: [],
          counters: { PAG: 0, REP: 0, DEP: 0, DEV: 0 },
          createdAt: new Date().toISOString(),
        });
        setSelectedId(ref.id);
        toast.success('Arranjo criado.');
      }
      setArrangementDialog({ open: false, edit: null });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'bus_arrangements');
      toast.error('Falha ao salvar o arranjo.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  // ===== Participantes =====

  const participants = selected?.participants ?? [];

  const inArrangement = useCallback(
    (publisherId?: string) => participants.some((p) => p.publisherId === publisherId),
    [participants],
  );

  /**
   * Grava o CPF no participante do arranjo e, quando é publicador, também no
   * cadastro dele. Nunca inclui o valor em log ou mensagem.
   */
  const commitCpf = async (cpf: string, participant?: BusParticipant, publisher?: Publisher) => {
    if (!selected || !canSeeCpf) return;
    setSaving(true);
    try {
      const writes: Promise<unknown>[] = [];
      if (publisher) {
        writes.push(
          updateDoc(doc(db, 'publishers', publisher.id), {
            cpf,
            updatedAt: serverTimestamp(),
          }),
        );
      }
      if (participant) {
        const next = participants.map((p) => (p.id === participant.id ? { ...p, cpf } : p));
        writes.push(
          updateDoc(doc(db, 'bus_arrangements', selected.id), {
            participants: next,
            managerUids,
            updatedAt: new Date().toISOString(),
          }),
        );
      }
      await Promise.all(writes);
      toast.success('CPF salvo.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'publishers');
      toast.error('Não foi possível salvar o CPF.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  const togglePublisher = async (publisher: Publisher) => {
    if (!selected || !canEdit) return;
    const existing = participants.find((p) => p.publisherId === publisher.id);
    let next: BusParticipant[];
    if (existing) {
      if (existing.payments?.some((pay) => !pay.canceled) || (existing.refunds?.length ?? 0) > 0) {
        toast.error('Este participante já tem valores registrados. Use "Desistiu" na aba Recebimentos.', {
          duration: 7000,
        });
        return;
      }
      next = participants.filter((p) => p.id !== existing.id);
    } else {
      next = [
        ...participants,
        {
          id: createId(),
          publisherId: publisher.id,
          name: fullName(publisher),
          groupName: groupName(publisher.groupId),
          phone: publisher.phone || publisher.secondaryPhone || '',
          cpf: publisher.cpf || '',
          status: 'ativo',
          joinedAt: new Date().toISOString(),
          payments: [],
        },
      ];
    }
    await saveArrangement({ participants: next });
  };

  const addAvulso = async () => {
    if (!selected || !canEdit) return;
    if (!avulsoForm.name.trim()) {
      toast.error('Informe o nome.');
      return;
    }
    if (canSeeCpf && avulsoForm.cpf && !isValidCPF(avulsoForm.cpf)) {
      toast.error('CPF inválido.');
      return;
    }
    await saveArrangement({
      participants: [
        ...participants,
        {
          id: createId(),
          name: avulsoForm.name.trim(),
          phone: avulsoForm.phone.trim(),
          ...(canSeeCpf && avulsoForm.cpf ? { cpf: avulsoForm.cpf } : {}),
          status: 'ativo',
          joinedAt: new Date().toISOString(),
          payments: [],
        },
      ],
    });
    setAvulsoOpen(false);
    setAvulsoForm({ name: '', phone: '', cpf: '' });
    toast.success('Participante avulso adicionado.');
  };

  const selectWholeGroup = async (groupId: string) => {
    if (!selected || !canEdit || !groupId) return;
    const missing = publishers.filter((p) => p.groupId === groupId && !inArrangement(p.id));
    if (!missing.length) {
      toast.info('Todos deste grupo já estão no arranjo.');
      return;
    }
    const additions: BusParticipant[] = missing.map((publisher) => ({
      id: createId(),
      publisherId: publisher.id,
      name: fullName(publisher),
      groupName: groupName(publisher.groupId),
      phone: publisher.phone || publisher.secondaryPhone || '',
      cpf: publisher.cpf || '',
      status: 'ativo',
      joinedAt: new Date().toISOString(),
      payments: [],
    }));
    await saveArrangement({ participants: [...participants, ...additions] });
    toast.success(`${additions.length} participante(s) adicionado(s).`);
  };

  const filteredPublishers = useMemo(() => {
    const term = search.trim().toLowerCase();
    return publishers
      .filter((p) => p.status !== 'removido')
      .filter((p) => (groupFilter ? p.groupId === groupFilter : true))
      .filter((p) => (term ? fullName(p).toLowerCase().includes(term) : true))
      .sort((a, b) => fullName(a).localeCompare(fullName(b)));
  }, [publishers, search, groupFilter]);

  // ===== Recibos =====

  const buildReceipt = useCallback(
    (
      kind: BusReceiptKind,
      payload: {
        receiptNo: string;
        authCode: string;
        amount: number;
        issuedAt: string;
        participant?: BusParticipant;
        participantName?: string;
        receivedByName?: string;
        methodLabel?: string;
        totalPaid?: number;
        balance?: number;
        fromName?: string;
        toName?: string;
        coveredCount?: number;
        depositedByName?: string;
        bankRef?: string;
        hasPhoto?: boolean;
        note?: string;
      },
    ): BusReceiptData => ({
      kind,
      congregationName: settings.congregationName || 'Congregação Jardim Califórnia',
      congregationAddress: settings.address,
      congregationNumber: settings.congregationNumber,
      arrangementTitle: selected?.title ?? '',
      arrangementDate: formatDateBR(selected?.date),
      receiptNo: payload.receiptNo,
      authCode: payload.authCode,
      issuedAt: payload.issuedAt,
      amount: payload.amount,
      participantName: payload.participant?.name ?? payload.participantName,
      participantPhone: payload.participant?.phone,
      receivedByName: payload.receivedByName,
      methodLabel: payload.methodLabel,
      totalPaid: payload.totalPaid,
      balance: payload.balance,
      fromName: payload.fromName,
      toName: payload.toName,
      coveredCount: payload.coveredCount,
      depositedByName: payload.depositedByName,
      bankRef: payload.bankRef,
      hasPhoto: payload.hasPhoto,
      note: payload.note,
    }),
    [selected, settings],
  );

  const runReceipt = async (data: BusReceiptData, mode: 'print' | 'download' | 'whatsapp') => {
    try {
      const bytes = await generateBusReceiptPDF(data);
      if (mode === 'print') {
        openPDFForPrint(bytes);
      } else if (mode === 'download') {
        downloadPDF(bytes, busReceiptFileName(data));
      } else {
        downloadPDF(bytes, busReceiptFileName(data));
        const phone = (data.participantPhone || '').replace(/\D/g, '');
        const text = [
          `${data.congregationName}`,
          `Arranjo de Ônibus - ${data.arrangementTitle}`,
          `${KIND_LABEL[data.kind]}: ${data.receiptNo}`,
          `Valor: ${formatBRL(data.amount)}`,
          `Código de autenticação: ${data.authCode}`,
          data.balance !== undefined ? `Saldo restante: ${formatBRL(data.balance)}` : '',
          '',
          'O PDF foi baixado. Anexe no WhatsApp para enviar.',
        ]
          .filter(Boolean)
          .join('\n');
        const url = phone
          ? `https://wa.me/55${phone}?text=${encodeURIComponent(text)}`
          : `https://wa.me/?text=${encodeURIComponent(text)}`;
        window.open(url, '_blank');
      }
    } catch (error) {
      console.error(error);
      toast.error('Falha ao gerar o PDF do recibo.');
    }
  };

  const listCounts = useMemo<Record<PassengerListFilter, number>>(() => {
    const active = participants.filter((p) => p.status !== 'desistente');
    return {
      all: active.length,
      paid: active.filter((p) => participantPaid(p) > 0).length,
      unpaid: active.filter(
        (p) => participantBalance(p, selected?.seatPrice ?? 0) > 0.005,
      ).length,
    };
  }, [participants, selected?.seatPrice]);

  const downloadPassengerList = async (
    mode: 'download' | 'print',
    filter: PassengerListFilter = listFilter,
  ) => {
    if (!selected) return;
    // Desistentes nunca vão na lista enviada à empresa de ônibus.
    const active = participants.filter((p) => p.status !== 'desistente');
    const listed = active.filter((p) => {
      if (filter === 'paid') return participantPaid(p) > 0;
      if (filter === 'unpaid') return participantBalance(p, selected.seatPrice) > 0.005;
      return true;
    });
    if (!listed.length) {
      toast.info(`Nenhum passageiro na lista "${LIST_FILTER_LABEL[filter]}".`);
      return;
    }
    const publisherById = new Map(publishers.map((p) => [p.id, p]));
    const data: BusPassengerListData = {
      congregationName: settings.congregationName || 'Congregação Jardim Califórnia',
      congregationAddress: settings.address,
      congregationNumber: settings.congregationNumber,
      arrangementTitle: selected.title,
      scopeLabel: LIST_FILTER_LABEL[filter],
      sheets: passengerListDays(selected),
      generatedAt: new Date().toISOString(),
      passengers: listed.map((p) => ({
        name: p.name,
        cpf: p.cpf || publisherById.get(p.publisherId || '')?.cpf || '',
        phone: p.phone,
        groupName: p.groupName,
      })),
    };
    try {
      const bytes = await generateBusPassengerListPDF(data);
      if (mode === 'print') openPDFForPrint(bytes);
      else downloadPDF(bytes, busPassengerListFileName(data));
      toast.success(
        `${LIST_FILTER_LABEL[filter]}: ${listed.length} passageiro(s) em ${data.sheets.length} dia(s).`,
      );
    } catch (error) {
      console.error(error);
      toast.error('Falha ao gerar a lista de passageiros.');
    }
  };

  // ===== Recebimentos =====

  const openPayment = (participant: BusParticipant) => {
    if (!canEdit) return;
    const balance = participantBalance(participant, selected?.seatPrice ?? 0);
    if (balance <= 0.005) {
      // Trava: quitado nunca lança PAG; o valor extra segue como donativo.
      openDonation(participant);
      return;
    }
    const meAsReceiver = [...responsibleOptions.collector, ...responsibleOptions.depositor].find(
      (option) =>
        option.id === user?.uid || (user ? loginMatchesPublisher(user, option.publisher) : false),
    );
    setPaymentTarget(participant);
    setPayForm({
      amount: formatMoneyInput(Math.max(0, balance).toFixed(2)),
      method: 'dinheiro',
      // Quem está lançando e é designado vira o recebedor padrão; o nome dele
      // é que aparece no recibo. Se não for designado, mantém o assistente.
      receivedById: meAsReceiver?.id || selected?.collectorId || receiverOptions[0]?.id || '',
    });
  };

  const registerPayment = async () => {
    if (!selected || !paymentTarget) return;
    const amount = parseMoney(payForm.amount);
    if (!amount || amount <= 0) {
      toast.error('Informe um valor válido.');
      return;
    }
    const remaining = participantBalance(paymentTarget, selected.seatPrice);
    if (remaining <= 0.005) {
      toast.error('Este participante já quitou. Remova um pagamento para lançar outro valor.');
      setPaymentTarget(null);
      return;
    }
    if (amount > remaining + 0.005) {
      toast.error(`Valor acima do saldo devido (${formatBRL(remaining)}).`);
      return;
    }
    const receivedById =
      payForm.receivedById || selected.collectorId || receiverOptions[0]?.id || user?.uid || '';
    const receivedByName = receiverName(receivedById) || selected.collectorName || 'Responsável';

    const authCode = generateAuthCode();
    const issuedAt = new Date().toISOString();

    setSaving(true);
    try {
      const receiptNo = await reserveReceiptNo('PAG');
      const payment: BusPayment = {
        id: createId(),
        date: issuedAt,
        amount,
        method: payForm.method,
        receiptNo,
        authCode,
        receivedById,
        receivedByName,
      };

      const nextParticipants = participants.map((p) =>
        p.id === paymentTarget.id ? { ...p, payments: [...(p.payments ?? []), payment] } : p,
      );

      await saveArrangement({ participants: nextParticipants });
      const updated = nextParticipants.find((p) => p.id === paymentTarget.id)!;
      const totalPaid = participantPaid(updated);
      const balance = participantBalance(updated, selected.seatPrice);
      setReceipt(
        buildReceipt('PAG', {
          receiptNo,
          authCode,
          amount,
          issuedAt,
          participant: updated,
          receivedByName,
          methodLabel: PAYMENT_METHOD_LABEL[payForm.method],
          totalPaid,
          balance,
        }),
      );
      setPaymentTarget(null);
      toast.success(`Pagamento registrado — ${receiptNo}`);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'bus_arrangements');
      toast.error('Não foi possível registrar o pagamento.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  // ===== Donativos =====

  /** Abre o lançamento de donativo; ao virar do botão de quem quitou, sugere o nome. */
  const openDonation = (participant?: BusParticipant) => {
    if (!canEdit) return;
    const meAsReceiver = [...responsibleOptions.collector, ...responsibleOptions.depositor].find(
      (option) =>
        option.id === user?.uid || (user ? loginMatchesPublisher(user, option.publisher) : false),
    );
    setDonationForm({
      amount: '',
      method: 'dinheiro',
      receivedById: meAsReceiver?.id || selected?.collectorId || receiverOptions[0]?.id || '',
      donorName: participant?.name || '',
    });
    setDonationOpen(true);
  };

  const registerDonation = async () => {
    if (!selected) return;
    const amount = parseMoney(donationForm.amount);
    if (!amount || amount <= 0) {
      toast.error('Informe um valor válido para o donativo.');
      return;
    }
    const receivedById =
      donationForm.receivedById || selected.collectorId || receiverOptions[0]?.id || user?.uid || '';
    const receivedByName = receiverName(receivedById) || selected.collectorName || 'Responsável';
    const donorName = donationForm.donorName.trim();
    const authCode = generateAuthCode();
    const issuedAt = new Date().toISOString();

    setSaving(true);
    try {
      const receiptNo = await reserveReceiptNo('DON');
      const donation: BusDonation = {
        id: createId(),
        date: issuedAt,
        amount,
        method: donationForm.method,
        receiptNo,
        authCode,
        receivedById,
        receivedByName,
        ...(donorName ? { donorName } : {}),
      };
      await saveArrangement({ donations: [...(selected.donations ?? []), donation] });
      setReceipt(
        buildReceipt('DON', {
          receiptNo,
          authCode,
          amount,
          issuedAt,
          participantName: donorName || 'Doador anônimo',
          receivedByName,
          methodLabel: PAYMENT_METHOD_LABEL[donationForm.method],
          note: 'Donativo para o custo do onibus - nao vinculado a passageiro.',
        }),
      );
      setDonationOpen(false);
      toast.success(`Donativo registrado — ${receiptNo}`);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'bus_arrangements');
      toast.error('Não foi possível registrar o donativo.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  /** Mesmo padrão dos pagamentos: cancela o donativo sem apagar o recibo. */
  const removeDonation = async (donationId: string) => {
    if (!selected || !canEdit) return;
    const donation = (selected.donations ?? []).find((d) => d.id === donationId);
    if (!donation || donation.canceled) return;
    const nextDonations = (selected.donations ?? []).map((d) =>
      d.id === donationId
        ? {
            ...d,
            canceled: {
              at: new Date().toISOString(),
              reason: 'Donativo removido',
              byName: user?.displayName || 'Responsável',
            },
          }
        : d,
    );
    try {
      await saveArrangement({ donations: nextDonations });
      setDonationToRemove(null);
      toast.success('Donativo cancelado. Valor removido do caixa e do arrecadado.');
    } catch {
      // saveArrangement já exibiu o motivo da falha.
    }
  };

  /**
   * Cancela um repasse de teste/erro: o valor volta para quem entregou, sai de
   * quem recebeu e os recibos cobertos voltam a ficar disponíveis. O recibo REP
   * continua no histórico, riscado.
   */
  const cancelTransfer = async (transferId: string) => {
    if (!selected || !canEdit) return;
    const transfer = (selected.transfers ?? []).find((t) => t.id === transferId);
    if (!transfer || transfer.canceled) return;
    const nextTransfers = (selected.transfers ?? []).map((t) =>
      t.id === transferId
        ? {
            ...t,
            canceled: {
              at: new Date().toISOString(),
              reason: 'Repasse cancelado (teste ou valor incorreto)',
              byName: user?.displayName || 'Responsável',
            },
          }
        : t,
    );
    try {
      await saveArrangement({ transfers: nextTransfers });
      setTransferToCancel(null);
      toast.success('Repasse cancelado. O valor voltou para quem entregou.');
    } catch {
      // saveArrangement já exibiu o motivo da falha.
    }
  };

  /**
   * Cancelamento lógico do recebimento: o recibo continua no histórico (com
   * número reservado), mas deixa de contar no total pago, no saldo e no caixa.
   */
  const removePayment = async (participantId: string, paymentId: string) => {
    if (!selected || !canEdit || saving) return;
    const participant = participants.find((p) => p.id === participantId);
    const payment = participant?.payments?.find((p) => p.id === paymentId);
    if (!participant || !payment || payment.canceled) return;

    const nextParticipants = participants.map((p) =>
      p.id === participantId
        ? {
            ...p,
            payments: (p.payments ?? []).map((pay) =>
              pay.id === paymentId
                ? {
                    ...pay,
                    canceled: {
                      at: new Date().toISOString(),
                      reason: 'Recebimento removido (duplicado ou valor incorreto)',
                      byName: user?.displayName || 'Responsável',
                    },
                  }
                : pay,
            ),
          }
        : p,
    );

    try {
      await saveArrangement({ participants: nextParticipants });
      setRemovePaymentId(null);
      toast.success('Pagamento removido. Saldo e caixa recalculados.');
    } catch {
      // saveArrangement já exibiu o motivo da falha.
    }
  };

  const markDesistente = async (mode: 'refund' | 'retain' | 'remove') => {
    if (!selected || !desistTarget) return;
    const participant = desistTarget;
    const paid = participantPaid(participant);

    try {
      if (mode === 'remove') {
        await saveArrangement({ participants: participants.filter((p) => p.id !== participant.id) });
        setDesistTarget(null);
        return;
      }

      if (mode === 'retain') {
        await saveArrangement({
          participants: participants.map((p) =>
            p.id === participant.id ? { ...p, status: 'desistente', retained: true } : p,
          ),
        });
        setDesistTarget(null);
        toast.success('Desistência registrada. Valor permanece no caixa do arranjo.');
        return;
      }

      // Devolução: o dinheiro sai de quem está com ele — e só se houver saldo.
      // Antes havia um fallback para `hands[0]`, que podia devolver um valor
      // maior do que a pessoa tinha e gerar saldo negativo.
      const holder = hands.find((h) => h.id !== participant.id && h.amount >= paid - 0.005);
      if (!holder) {
        toast.error(
          `Ninguém está com ${formatBRL(paid)} disponível para devolver. Confira o quadro "Em mãos".`,
        );
        return;
      }

      const authCode = generateAuthCode();
      const issuedAt = new Date().toISOString();
      const receiptNo = await reserveReceiptNo('DEV');
      const refund: BusRefund = {
        id: createId(),
        date: issuedAt,
        amount: paid,
        fromId: holder.id,
        fromName: holder.name,
        receiptNo,
        authCode,
        note: 'Desistência do arranjo',
      };

      const nextParticipants = participants.map((p) =>
        p.id === participant.id
          ? { ...p, status: 'desistente' as const, refunds: [...(p.refunds ?? []), refund] }
          : p,
      );

      await saveArrangement({ participants: nextParticipants });
      setReceipt(
        buildReceipt('DEV', {
          receiptNo,
          authCode,
          amount: paid,
          issuedAt,
          participant,
          fromName: holder.name,
          note: 'Desistência do arranjo',
        }),
      );
      setDesistTarget(null);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'bus_arrangements');
      toast.error('Não foi possível registrar a desistência.', { duration: 8000 });
    }
  };

  /** Volta um desistente para a lista, cancelando lançamentos feitos como teste. */
  const reactivateParticipant = async () => {
    if (!selected || !canEdit || !reactivateTarget) return;
    const targetId = reactivateTarget.id;
    const at = new Date().toISOString();
    const nextParticipants = participants.map((p) =>
      p.id === targetId
        ? {
            ...p,
            status: 'ativo' as const,
            retained: false,
            payments: (p.payments ?? []).map((pay) =>
              pay.canceled
                ? pay
                : {
                    ...pay,
                    canceled: {
                      at,
                      reason: 'Participante reativado - lancamento de teste',
                      byName: user?.displayName || 'Responsável',
                    },
                  },
            ),
            refunds: [],
          }
        : p,
    );
    try {
      await saveArrangement({ participants: nextParticipants });
      setReactivateTarget(null);
      toast.success('Participante reativado. Saldo e caixa recalculados.');
    } catch {
      // saveArrangement já exibiu o motivo da falha.
    }
  };

  // ===== Repasses e depósitos =====

  const registerTransfer = async (entry: HandsEntry) => {
    if (!selected) return;
    const amount = entry.amount;
    if (amount <= 0.005) {
      toast.info('Não há saldo em mãos para repassar.');
      return;
    }
    const toId = selected.depositorId;
    if (!toId || toId === entry.id) {
      toast.error('Defina quem deposita, diferente de quem está com o dinheiro.');
      return;
    }
    const toName = receiverName(toId) || selected.depositorName || 'Depositante';

    // Recibos cobertos por repasse cancelado voltam a ficar disponíveis.
    const alreadyCovered = new Set(
      (selected.transfers ?? [])
        .filter((t) => !t.canceled)
        .flatMap((t) => t.coveredPayments ?? []),
    );
    const coveredPayments = [
      ...participants.flatMap((p) => p.payments ?? []),
      ...(selected.donations ?? []),
    ]
      .filter((pay) => !pay.canceled && pay.receivedById === entry.id && !alreadyCovered.has(pay.receiptNo))
      .map((pay) => pay.receiptNo);

    const authCode = generateAuthCode();
    const issuedAt = new Date().toISOString();

    setSaving(true);
    try {
      const receiptNo = await reserveReceiptNo('REP');
      const transfer: BusTransfer = {
        id: createId(),
        date: issuedAt,
        amount,
        fromId: entry.id,
        fromName: entry.name,
        toId,
        toName,
        receiptNo,
        authCode,
        coveredPayments,
      };

      await saveArrangement({ transfers: [...(selected.transfers ?? []), transfer] });

      setReceipt(
        buildReceipt('REP', {
          receiptNo,
          authCode,
          amount,
          issuedAt,
          fromName: entry.name,
          toName,
          coveredCount: coveredPayments.length,
        }),
      );
      toast.success(`Repasse registrado — ${receiptNo}`);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'bus_arrangements');
      toast.error('Não foi possível registrar o repasse.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  const openDeposit = () => {
    if (!selected || !canEdit) return;
    const depositorHands = hands.find((h) => h.id === selected.depositorId);
    if (!depositorHands || depositorHands.amount <= 0.005) {
      toast.info('Não há valor em mãos de quem deposita.');
      return;
    }
    setDepForm({ bankRef: '', photo: '', processing: false });
    setDepositOpen(true);
  };

  const handlePhoto = async (file?: File | null) => {
    if (!file) return;
    setDepForm((prev) => ({ ...prev, processing: true }));
    try {
      const dataUrl = await compressImage(file);
      setDepForm((prev) => ({ ...prev, photo: dataUrl, processing: false }));
    } catch (error) {
      console.error(error);
      toast.error('Não foi possível processar a foto do comprovante.');
      setDepForm((prev) => ({ ...prev, processing: false }));
    }
  };

  const registerDeposit = async () => {
    if (!selected) return;
    const depositor = hands.find((h) => h.id === selected.depositorId);
    const amount = depositor?.amount ?? 0;
    if (amount <= 0.005) {
      toast.info('Nada a depositar.');
      return;
    }
    if (!depForm.photo) {
      toast.error('Anexe a foto do comprovante do banco.');
      return;
    }

    const authCode = generateAuthCode();
    const issuedAt = new Date().toISOString();
    const byName =
      depositor?.name || nameOf(selected.depositorId) || selected.depositorName || 'Depositante';

    setSaving(true);
    try {
      const receiptNo = await reserveReceiptNo('DEP');
      const depositRef = await addDoc(collection(db, 'bus_deposits'), {
        arrangementId: selected.id,
        date: issuedAt,
        amount,
        byId: selected.depositorId ?? '',
        byName,
        bankRef: depForm.bankRef.trim(),
        receiptNo,
        authCode,
        hasPhoto: true,
        createdAt: issuedAt,
      });

      await setDoc(doc(db, 'bus_deposits', depositRef.id, 'photo', 'receipt'), {
        dataUrl: depForm.photo,
        createdAt: issuedAt,
      });

      setReceipt(
        buildReceipt('DEP', {
          receiptNo,
          authCode,
          amount,
          issuedAt,
          depositedByName: byName,
          bankRef: depForm.bankRef.trim(),
          hasPhoto: true,
        }),
      );
      setDepositOpen(false);
      toast.success(`Depósito registrado — ${receiptNo}`);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'bus_deposits');
      toast.error('Falha ao registrar o depósito.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  /**
   * Corrige o valor de um depósito já emitido (ex.: lançamento de teste que
   * inflou o valor). O recibo DEP mantém o número; só o valor muda.
   */
  const saveDepositAmount = async () => {
    if (!depositEdit) return;
    const amount = parseMoney(depositEdit.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      toast.error('Informe um valor válido para o depósito.');
      return;
    }
    setSaving(true);
    try {
      await updateDoc(doc(db, 'bus_deposits', depositEdit.id), {
        amount: Math.round(amount * 100) / 100,
        updatedAt: new Date().toISOString(),
      });
      setDepositEdit(null);
      toast.success('Valor do depósito corrigido.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'bus_deposits');
      toast.error('Não foi possível corrigir o depósito.', { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };

  const viewPhoto = async (depositId: string) => {
    try {
      const snap = await getDoc(doc(db, 'bus_deposits', depositId, 'photo', 'receipt'));
      if (!snap.exists()) {
        toast.info('Este depósito não tem comprovante anexado.');
        return;
      }
      setPhotoView((snap.data() as { dataUrl: string }).dataUrl);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, 'bus_deposits/photo');
      toast.error('Não foi possível abrir o comprovante.');
    }
  };

  // ===== Histórico unificado =====

  const ledger = useMemo<LedgerEntry[]>(() => {
    if (!selected) return [];
    const entries: LedgerEntry[] = [];

    participants.forEach((p) => {
      (p.payments ?? []).forEach((pay) => {
        entries.push({
          kind: 'PAG',
          receiptNo: pay.receiptNo,
          authCode: pay.authCode,
          date: pay.date,
          amount: pay.amount,
          person: p.name,
          participantId: p.id,
          paymentId: pay.id,
          canceled: Boolean(pay.canceled),
        });
      });
      (p.refunds ?? []).forEach((refund) => {
        entries.push({
          kind: 'DEV',
          receiptNo: refund.receiptNo,
          authCode: refund.authCode,
          date: refund.date,
          amount: refund.amount,
          person: p.name,
          participantId: p.id,
          refundId: refund.id,
        });
      });
    });

    (selected.donations ?? []).forEach((donation) => {
      entries.push({
        kind: 'DON',
        receiptNo: donation.receiptNo,
        authCode: donation.authCode,
        date: donation.date,
        amount: donation.amount,
        person: donation.donorName ? `Donativo · ${donation.donorName}` : 'Donativo',
        donationId: donation.id,
        canceled: Boolean(donation.canceled),
      });
    });

    (selected.transfers ?? []).forEach((transfer) => {
      entries.push({
        kind: 'REP',
        receiptNo: transfer.receiptNo,
        authCode: transfer.authCode,
        date: transfer.date,
        amount: transfer.amount,
        person: `${displayPerson(transfer.fromName, transfer.fromId)} → ${displayPerson(transfer.toName, transfer.toId)}`,
        transferId: transfer.id,
        canceled: Boolean(transfer.canceled),
      });
    });

    deposits.forEach((deposit) => {
      entries.push({
        kind: 'DEP',
        receiptNo: deposit.receiptNo,
        authCode: deposit.authCode,
        date: deposit.date,
        amount: deposit.amount,
        person: displayPerson(deposit.byName, deposit.byId),
        depositId: deposit.id,
      });
    });

    return entries.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }, [participants, selected, deposits, displayPerson]);

  const reprint = (entry: LedgerEntry) => {
    if (!selected) return;
    if (entry.kind === 'PAG') {
      const participant = participants.find((p) => p.id === entry.participantId);
      const payment = participant?.payments?.find((p) => p.id === entry.paymentId);
      if (!participant || !payment) return;
      setReceipt(
        buildReceipt('PAG', {
          receiptNo: payment.receiptNo,
          authCode: payment.authCode,
          amount: payment.amount,
          issuedAt: payment.date,
          participant,
          receivedByName: payment.receivedByName,
          methodLabel: PAYMENT_METHOD_LABEL[payment.method],
          totalPaid: participantPaid(participant),
          balance: participantBalance(participant, selected.seatPrice),
          note: payment.canceled
            ? 'RECIBO CANCELADO - nao considerar no total pago.'
            : undefined,
        }),
      );
      return;
    }
    if (entry.kind === 'DON') {
      const donation = (selected.donations ?? []).find((d) => d.id === entry.donationId);
      if (!donation) return;
      setReceipt(
        buildReceipt('DON', {
          receiptNo: donation.receiptNo,
          authCode: donation.authCode,
          amount: donation.amount,
          issuedAt: donation.date,
          participantName: donation.donorName || 'Doador anônimo',
          receivedByName: donation.receivedByName,
          methodLabel: PAYMENT_METHOD_LABEL[donation.method],
          note: donation.canceled
            ? 'RECIBO CANCELADO - nao considerar no arrecadado.'
            : 'Donativo para o custo do onibus - nao vinculado a passageiro.',
        }),
      );
      return;
    }
    if (entry.kind === 'REP') {
      const transfer = (selected.transfers ?? []).find((t) => t.id === entry.transferId);
      if (!transfer) return;
      setReceipt(
        buildReceipt('REP', {
          receiptNo: transfer.receiptNo,
          authCode: transfer.authCode,
          amount: transfer.amount,
          issuedAt: transfer.date,
          fromName: transfer.fromName,
          toName: transfer.toName,
          coveredCount: (transfer.coveredPayments ?? []).length,
          note: transfer.canceled
            ? 'RECIBO CANCELADO - repasse de teste/erro, valor devolvido a quem entregou.'
            : undefined,
        }),
      );
      return;
    }
    if (entry.kind === 'DEP') {
      const deposit = deposits.find((d) => d.id === entry.depositId);
      if (!deposit) return;
      setReceipt(
        buildReceipt('DEP', {
          receiptNo: deposit.receiptNo,
          authCode: deposit.authCode,
          amount: deposit.amount,
          issuedAt: deposit.date,
          depositedByName: deposit.byName,
          bankRef: deposit.bankRef,
          hasPhoto: deposit.hasPhoto,
        }),
      );
      return;
    }
    const participant = participants.find((p) => p.id === entry.participantId);
    const refund = participant?.refunds?.find((r) => r.id === entry.refundId);
    if (!participant || !refund) return;
    setReceipt(
      buildReceipt('DEV', {
        receiptNo: refund.receiptNo,
        authCode: refund.authCode,
        amount: refund.amount,
        issuedAt: refund.date,
        participant,
        fromName: refund.fromName,
        note: refund.note,
      }),
    );
  };

  // ===== Render =====

  if (!user) return null;

  return (
    <>
      {!arrangements.length ? (
        <div className="space-y-6">
          <header>
            <h1 className="text-xl font-black text-white tracking-tight">Arranjo de Ônibus</h1>
            <p className="text-[11px] font-medium text-[#94A3B8]">
              Rateio de viagem, recebimentos, repasses e depósitos.
            </p>
          </header>
          <div className="rounded-xl border border-dashed border-[#1E293B] bg-[#0F172A] p-10 text-center">
            <Bus className="mx-auto h-8 w-8 text-[#0EA5E9]" />
            <p className="mt-3 text-sm font-bold text-white">Nenhum arranjo criado</p>
            <p className="mt-1 text-[11px] text-[#94A3B8]">
              Comece informando o custo do ônibus, os assentos e o valor por assento.
            </p>
            <Button onClick={openNewArrangement} className="mt-5 h-10 gap-2 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7]">
              <Plus className="h-4 w-4" /> Criar arranjo
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Cabeçalho */}
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-black text-white tracking-tight">Arranjo de Ônibus</h1>
          <p className="text-[11px] font-medium text-[#94A3B8]">
            Rateio de viagem, recebimentos, repasses e depósitos.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedId ?? ''}
            onChange={(e) => setSelectedId(e.target.value)}
            className="h-9 rounded-lg border border-[#1E293B] bg-[#0F172A] px-3 text-xs font-medium text-white"
          >
            {arrangements.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title} · {formatDateBR(a.date)}
              </option>
            ))}
          </select>
          <select
            value={listFilter}
            onChange={(e) => setListFilter(e.target.value as PassengerListFilter)}
            title="Qual lista de passageiros gerar"
            className="h-9 rounded-lg border border-[#1E293B] bg-[#0F172A] px-2 text-[11px] font-bold text-[#94A3B8]"
          >
            <option value="paid">Quem pagou ({listCounts.paid})</option>
            <option value="unpaid">Não pagou / em aberto ({listCounts.unpaid})</option>
            <option value="all">Todos ({listCounts.all})</option>
          </select>
          <Button
            variant="outline"
            onClick={() => downloadPassengerList('download')}
            title={`Gerar PDF: ${LIST_FILTER_LABEL[listFilter]} — com check de ida e volta`}
            className="h-9 gap-2 border-[#1E293B] text-[11px] font-bold text-[#94A3B8] hover:text-white"
          >
            <FileText className="h-4 w-4" /> Lista PDF
          </Button>
          {canEdit && (
            <Button
              variant="outline"
              onClick={openEditArrangement}
              className="h-9 gap-2 border-[#1E293B] text-[11px] font-bold text-[#94A3B8] hover:text-white"
            >
              <Settings2 className="h-4 w-4" /> Editar
            </Button>
          )}
          {canCreate && (
            <Button
              onClick={openNewArrangement}
              className="h-9 gap-2 bg-[#0EA5E9] text-[11px] font-bold text-white hover:bg-[#0284C7]"
            >
              <Plus className="h-4 w-4" /> Novo
            </Button>
          )}
          {canDelete && (
            <Button
              variant="outline"
              onClick={() => {
                setDeleteConfirm('');
                setDeleteOpen(true);
              }}
              title="Excluir este arranjo e todos os depósitos (somente dono)"
              className="h-9 gap-2 border-red-500/40 text-[11px] font-bold text-red-400 hover:border-red-500 hover:text-red-300"
            >
              <Trash2 className="h-4 w-4" /> Excluir
            </Button>
          )}
        </div>
      </header>

      {!canEdit && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] font-medium text-amber-300">
          <AlertTriangle className="h-4 w-4" />
          Modo leitura: apenas os 2 responsáveis deste arranjo podem alterar.
        </div>
      )}

      {/* Resumo */}
      {summary && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <SummaryCard label="Custo do ônibus" value={formatBRL(summary.busTotal)} hint={`${summary.soldSeats}/${summary.seats} assentos`} />
          <SummaryCard
            label="Arrecadado"
            value={formatBRL(summary.netCashed)}
            hint={[
              summary.donatedTotal > 0
                ? `inclui ${formatBRL(summary.donatedTotal)} em donativos`
                : '',
              summary.missingFromParticipants > 0
                ? `a receber ${formatBRL(summary.missingFromParticipants)}`
                : 'tudo recebido',
            ]
              .filter(Boolean)
              .join(' · ')}
          />
          <SummaryCard
            label="Em mãos"
            value={formatBRL(hands.reduce((sum, h) => sum + Math.max(0, h.amount), 0))}
            hint={summary.toDeposit > 0 ? `falta depositar ${formatBRL(summary.toDeposit)}` : 'nada pendente'}
            tone={summary.toDeposit > 0 ? 'warn' : 'ok'}
          />
          <SummaryCard
            label="Depositado"
            value={formatBRL(summary.depositedTotal)}
            hint={
              summary.gapToCost > 0
                ? `faltam ${formatBRL(summary.gapToCost)} para o custo`
                : `sobra ${formatBRL(Math.abs(summary.gapToCost))}`
            }
            tone={summary.gapToCost > 0 ? 'warn' : 'ok'}
          />
        </div>
      )}

      {summary && summary.complementPerPerson > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] font-medium text-amber-300">
          <AlertTriangle className="h-4 w-4" />
          Com {summary.soldSeats} de {summary.seats} assentos, a arrecadação prevista não cobre o ônibus:
          faltam {formatBRL(summary.busTotal - summary.expectedRevenue)}. Seria {formatBRL(summary.complementPerPerson)} por pessoa.
        </div>
      )}

      {/* Equipe do arranjo — lida das designações de Publicadores */}
      <div className="rounded-xl border border-[#1E293B] bg-[#0F172A] p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Users className="h-4 w-4 text-[#0EA5E9]" />
          <p className="text-[10px] font-black uppercase tracking-widest text-white">Equipe do arranjo</p>
          <span className="text-[10px] text-[#64748B]">designada em Publicadores › Designação</span>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {busTeam.map((role) => (
            <div key={role.key} className="rounded-lg border border-[#1E293B]/70 bg-[#0B1220] px-3 py-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[#64748B]">{role.label}</p>
              <p
                className={`mt-1 text-xs font-bold ${role.names.length ? 'text-white' : 'text-[#475569]'}`}
              >
                {role.names.length ? role.names.join(', ') : 'Não designado'}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Abas */}
      <div className="flex flex-wrap gap-1 rounded-xl border border-[#1E293B] bg-[#0F172A] p-1">
        <TabButton active={tab === 'participants'} onClick={() => setTab('participants')} icon={<Users className="h-4 w-4" />}>
          Participantes
        </TabButton>
        <TabButton active={tab === 'payments'} onClick={() => setTab('payments')} icon={<Receipt className="h-4 w-4" />}>
          Recebimentos
        </TabButton>
        <TabButton active={tab === 'cash'} onClick={() => setTab('cash')} icon={<Wallet className="h-4 w-4" />}>
          Repasses e depósito
        </TabButton>
      </div>

      {/* ===== Aba Participantes ===== */}
      {tab === 'participants' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#64748B]" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar publicador..."
                className="h-9 border-[#1E293B] bg-[#0F172A] pl-9 text-xs text-white"
              />
            </div>
            <select
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              className="h-9 rounded-lg border border-[#1E293B] bg-[#0F172A] px-3 text-xs text-white"
            >
              <option value="">Todos os grupos</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            {canEdit && groupFilter && (
              <Button
                variant="outline"
                onClick={() => selectWholeGroup(groupFilter)}
                className="h-9 border-[#1E293B] text-[11px] font-bold text-[#94A3B8] hover:text-white"
              >
                Selecionar grupo inteiro
              </Button>
            )}
            {canEdit && (
              <Button
                variant="outline"
                onClick={() => setAvulsoOpen(true)}
                className="h-9 gap-2 border-[#1E293B] text-[11px] font-bold text-[#94A3B8] hover:text-white"
              >
                <UserPlus className="h-4 w-4" /> Não é publicador
              </Button>
            )}
          </div>

          <div className="overflow-x-auto rounded-xl border border-[#1E293B] bg-[#0F172A]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#1E293B] text-[10px] uppercase tracking-wider text-[#64748B]">
                <tr>
                  <th className="w-12 px-3 py-3">Vai</th>
                  <th className="px-3 py-3">Publicador</th>
                  <th className="px-3 py-3">Grupo</th>
                  <th className="px-3 py-3">Valor</th>
                  <th className="px-3 py-3">Telefone</th>
                  {canSeeCpf && <th className="px-3 py-3">CPF</th>}
                </tr>
              </thead>
              <tbody>
                {filteredPublishers.map((publisher) => {
                  const participant = participants.find((p) => p.publisherId === publisher.id);
                  return (
                    <tr key={publisher.id} className="border-b border-[#1E293B]/60 last:border-0 hover:bg-[#1E293B]/20">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={Boolean(participant)}
                          disabled={!canEdit}
                          onChange={() => togglePublisher(publisher)}
                          className="h-4 w-4 accent-[#0EA5E9]"
                        />
                      </td>
                      <td className="px-3 py-2 font-medium text-white">{fullName(publisher)}</td>
                      <td className="px-3 py-2 text-[#94A3B8]">{groupName(publisher.groupId) || '—'}</td>
                      <td className="px-3 py-2">
                        {participant ? (
                          <span className="font-bold text-[#0EA5E9]">
                            {formatBRL(participantDue(participant, selected?.seatPrice ?? 0))}
                          </span>
                        ) : (
                          <span className="text-[#64748B]">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-[#94A3B8]">{publisher.phone || publisher.secondaryPhone || '—'}</td>
                      {canSeeCpf && (
                        <td className="px-3 py-2">
                          <CpfField
                            value={participant?.cpf || publisher.cpf}
                            disabled={!canEdit}
                            onCommit={(cpf) => commitCpf(cpf, participant, publisher)}
                          />
                        </td>
                      )}
                    </tr>
                  );
                })}
                {participants
                  .filter((p) => !p.publisherId)
                  .map((participant) => (
                    <tr key={participant.id} className="border-b border-[#1E293B]/60 last:border-0 bg-[#0EA5E9]/5">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked
                          disabled={!canEdit}
                          onChange={() => {
                            if (!canEdit) return;
                            saveArrangement({ participants: participants.filter((p) => p.id !== participant.id) });
                          }}
                          className="h-4 w-4 accent-[#0EA5E9]"
                        />
                      </td>
                      <td className="px-3 py-2 font-medium text-white">
                        {participant.name}
                        <span className="ml-2 rounded bg-[#0EA5E9]/10 px-1.5 py-0.5 text-[9px] font-bold uppercase text-[#0EA5E9]">
                          avulso
                        </span>
                      </td>
                      <td className="px-3 py-2 text-[#94A3B8]">—</td>
                      <td className="px-3 py-2 font-bold text-[#0EA5E9]">
                        {formatBRL(participantDue(participant, selected?.seatPrice ?? 0))}
                      </td>
                      <td className="px-3 py-2 text-[#94A3B8]">{participant.phone || '—'}</td>
                      {canSeeCpf && (
                        <td className="px-3 py-2">
                          <CpfField
                            value={participant.cpf}
                            disabled={!canEdit}
                            onCommit={(cpf) => commitCpf(cpf, participant)}
                          />
                        </td>
                      )}
                    </tr>
                  ))}
              </tbody>
            </table>
            {!filteredPublishers.length && (
              <p className="px-4 py-8 text-center text-xs text-[#64748B]">Nenhum publicador encontrado.</p>
            )}
          </div>
        </div>
      )}

      {/* ===== Aba Recebimentos ===== */}
      {tab === 'payments' && (
        <div className="overflow-x-auto rounded-xl border border-[#1E293B] bg-[#0F172A]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#1E293B] text-[10px] uppercase tracking-wider text-[#64748B]">
              <tr>
                <th className="px-3 py-3">Participante</th>
                <th className="px-3 py-3">Devido</th>
                <th className="px-3 py-3">Pago</th>
                <th className="px-3 py-3">Saldo</th>
                <th className="px-3 py-3">Situação</th>
                <th className="px-3 py-3 text-right">Ações</th>
              </tr>
            </thead>
            <tbody>
              {participants.map((participant) => {
                const seatPrice = selected?.seatPrice ?? 0;
                const due = participantDue(participant, seatPrice);
                const paid = participantPaid(participant);
                const balance = participantBalance(participant, seatPrice);
                const status = participantStatus(participant, seatPrice);
                const inactive = participant.status === 'desistente';
                return (
                  <tr key={participant.id} className="border-b border-[#1E293B]/60 last:border-0 hover:bg-[#1E293B]/20">
                    <td className="px-3 py-2">
                      <p className="font-medium text-white">{participant.name}</p>
                      {inactive && (
                        <span className="text-[9px] font-bold uppercase text-[#64748B]">
                          desistente{participant.retained ? ' · valor retido' : ''}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-[#94A3B8]">{formatBRL(due)}</td>
                    <td className="px-3 py-2 text-white">{formatBRL(paid)}</td>
                    <td className={`px-3 py-2 font-bold ${balance > 0.005 ? 'text-amber-400' : 'text-emerald-400'}`}>
                      {formatBRL(balance)}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`rounded px-2 py-0.5 text-[9px] font-bold uppercase ${STATUS_STYLE[status]}`}>
                        {STATUS_LABEL[status]}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex justify-end gap-1">
                        {(participant.payments?.filter((pay) => !pay.canceled).length ?? 0) > 0 && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setPaymentsTarget(participant);
                              setRemovePaymentId(null);
                            }}
                            className="h-7 border-[#1E293B] text-[10px] font-bold text-[#94A3B8] hover:text-white"
                          >
                            Pagamentos ({participant.payments?.filter((pay) => !pay.canceled).length ?? 0})
                          </Button>
                        )}
                        {canEdit && !inactive && balance > 0.005 && (
                          <Button
                            size="sm"
                            onClick={() => openPayment(participant)}
                            className="h-7 bg-[#0EA5E9] text-[10px] font-bold text-white hover:bg-[#0284C7]"
                          >
                            Receber
                          </Button>
                        )}
                        {canEdit && !inactive && balance <= 0.005 && (
                          <Button
                            size="sm"
                            onClick={() => openDonation(participant)}
                            title="Já quitou. Para ajudar com um valor extra, lance como donativo: entra no custo do ônibus, mas não vira crédito para a pessoa."
                            className="h-7 border border-emerald-500/40 bg-emerald-500/10 text-[10px] font-bold text-emerald-300 hover:bg-emerald-500/20"
                          >
                            Donativo
                          </Button>
                        )}
                        {canEdit && !inactive && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setDesistTarget(participant)}
                            className="h-7 border-[#1E293B] text-[10px] font-bold text-[#94A3B8] hover:text-red-400"
                          >
                            Desistiu
                          </Button>
                        )}
                        {canEdit && inactive && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setReactivateTarget(participant)}
                            className="h-7 border-[#0EA5E9]/40 text-[10px] font-bold text-[#0EA5E9] hover:bg-[#0EA5E9]/10"
                          >
                            Reativar
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {(summary?.donatedTotal ?? 0) > 0 && (
                <tr className="border-b border-[#1E293B]/60 bg-emerald-500/5 last:border-0">
                  <td className="px-3 py-2">
                    <p className="font-medium text-emerald-300">Donativos</p>
                    <span className="text-[9px] font-bold uppercase text-[#64748B]">
                      fora do rateio · sem assento
                    </span>
                  </td>
                  <td className="px-3 py-2 text-[#64748B]">—</td>
                  <td className="px-3 py-2 font-bold text-emerald-300">
                    {formatBRL(summary?.donatedTotal ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-[#64748B]">—</td>
                  <td className="px-3 py-2">
                    <span className="rounded bg-emerald-500/10 px-2 py-0.5 text-[9px] font-bold uppercase text-emerald-400">
                      Arrecadado
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-1">
                      {canEdit && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => openDonation()}
                          className="h-7 border-emerald-500/40 text-[10px] font-bold text-emerald-300 hover:bg-emerald-500/10"
                        >
                          Donativo
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {!participants.length && (
            <p className="px-4 py-8 text-center text-xs text-[#64748B]">
              Nenhum participante ainda. Selecione na aba Participantes.
            </p>
          )}
        </div>
      )}

      {/* ===== Aba Repasses e depósito ===== */}
      {tab === 'cash' && (
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-xl border border-[#1E293B] bg-[#0F172A] p-4">
              <p className="mb-3 text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Em mãos</p>
              <div className="space-y-2">
                {hands.map((entry) => {
                  const received =
                    participants.reduce(
                      (sum, participant) =>
                        sum +
                        (participant.payments ?? [])
                          .filter((pay) => !pay.canceled && pay.receivedById === entry.id)
                          .reduce((total, pay) => total + (pay.amount || 0), 0),
                      0,
                    ) +
                    (selected?.donations ?? [])
                      .filter((pay) => !pay.canceled && pay.receivedById === entry.id)
                      .reduce((total, pay) => total + (pay.amount || 0), 0);
                  const roles: string[] = [];
                  if (received > 0.005) roles.push(`recebeu ${formatBRL(received)}`);
                  if (entry.id === selected?.depositorId) roles.push('deposita no banco');
                  else if (received <= 0.005) roles.push('recebe dos participantes');
                  return (
                    <div key={entry.id} className="flex items-center justify-between gap-2 rounded-lg bg-[#0B1220] px-3 py-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-white">{entry.name || userName(entry.id) || 'Responsável'}</p>
                        <p className="text-[10px] text-[#64748B]">{roles.join(' · ') || '—'}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`text-xs font-bold ${entry.amount > 0.005 ? 'text-amber-400' : 'text-[#64748B]'}`}>
                          {formatBRL(entry.amount)}
                        </span>
                        {canEdit && entry.amount > 0.005 && entry.id !== selected?.depositorId && (
                          <Button
                            size="sm"
                            onClick={() => registerTransfer(entry)}
                            className="h-7 gap-1 bg-[#0EA5E9] text-[10px] font-bold text-white hover:bg-[#0284C7]"
                          >
                            <ArrowRightLeft className="h-3 w-3" /> Repassar
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {canEdit && (
                <div className="mt-3 flex gap-2">
                  <Button
                    onClick={() => openDonation()}
                    variant="outline"
                    className="h-9 flex-1 gap-2 border-emerald-500/40 text-[11px] font-bold text-emerald-300 hover:bg-emerald-500/10"
                  >
                    <HeartHandshake className="h-4 w-4" /> Registrar donativo
                  </Button>
                  <Button
                    onClick={openDeposit}
                    variant="outline"
                    className="h-9 flex-1 gap-2 border-[#1E293B] text-[11px] font-bold text-[#94A3B8] hover:text-white"
                  >
                    <Upload className="h-4 w-4" /> Registrar depósito
                  </Button>
                </div>
              )}
            </div>

            <div className="rounded-xl border border-[#1E293B] bg-[#0F172A] p-4">
              <p className="mb-3 text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Histórico de documentos
              </p>
              <div className="max-h-[280px] space-y-1.5 overflow-y-auto pr-1">
                {ledger.map((entry) => (
                  <button
                    key={`${entry.kind}-${entry.receiptNo}`}
                    onClick={() => reprint(entry)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[#1E293B]/40"
                  >
                    <div className="min-w-0">
                      <p className={`truncate text-[11px] font-medium ${entry.canceled ? 'text-[#64748B] line-through' : 'text-white'}`}>
                        {entry.receiptNo} · {KIND_LABEL[entry.kind]}
                      </p>
                      <p className="truncate text-[10px] text-[#64748B]">
                        {entry.person} · {formatDateTimeBR(entry.date)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-bold text-[#94A3B8]">{formatBRL(entry.amount)}</span>
                      {entry.kind === 'DEP' && entry.depositId && (
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={(e) => {
                            e.stopPropagation();
                            viewPhoto(entry.depositId!);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.stopPropagation();
                              viewPhoto(entry.depositId!);
                            }
                          }}
                          className="text-[#0EA5E9]"
                        >
                          <FileImage className="h-3.5 w-3.5" />
                        </span>
                      )}
                      {entry.kind === 'DEP' && entry.depositId && canEdit && (
                        <span
                          role="button"
                          tabIndex={0}
                          title="Corrigir valor do depósito"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDepositEdit({
                              id: entry.depositId!,
                              receiptNo: entry.receiptNo,
                              amount: formatMoneyInput(String(entry.amount ?? 0)),
                            });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.stopPropagation();
                              setDepositEdit({
                                id: entry.depositId!,
                                receiptNo: entry.receiptNo,
                                amount: formatMoneyInput(String(entry.amount ?? 0)),
                              });
                            }
                          }}
                          className="text-[#F59E0B] hover:text-[#FBBF24]"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </span>
                      )}
                      {entry.kind === 'DON' && entry.donationId && !entry.canceled && canEdit && (
                        <span
                          role="button"
                          tabIndex={0}
                          title="Cancelar donativo"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDonationToRemove(entry.donationId!);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.stopPropagation();
                              setDonationToRemove(entry.donationId!);
                            }
                          }}
                          className="text-red-400 hover:text-red-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </span>
                      )}
                      {entry.kind === 'REP' && entry.transferId && !entry.canceled && canEdit && (
                        <span
                          role="button"
                          tabIndex={0}
                          title="Cancelar repasse (teste ou valor incorreto)"
                          onClick={(e) => {
                            e.stopPropagation();
                            setTransferToCancel(entry.transferId!);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.stopPropagation();
                              setTransferToCancel(entry.transferId!);
                            }
                          }}
                          className="text-red-400 hover:text-red-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </span>
                      )}
                      <Printer className="h-3.5 w-3.5 text-[#64748B]" />
                    </div>
                  </button>
                ))}
                {!ledger.length && (
                  <p className="py-6 text-center text-[11px] text-[#64748B]">Nenhum documento emitido ainda.</p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
        </div>
      )}

      {/* ===== Diálogo: criar/editar arranjo ===== */}
      <Dialog
        open={arrangementDialog.open}
        onOpenChange={(open) => setArrangementDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="bg-[#0F172A] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-white">
              {arrangementDialog.edit ? 'Editar arranjo' : 'Novo arranjo de ônibus'}
            </DialogTitle>
          </DialogHeader>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Tipo de evento
              </Label>
              <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
                {(['assembleia', 'congresso'] as BusEventType[]).map((type) => (
                  <label key={type} className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.eventType === type}
                      onChange={() => setForm((prev) => ({ ...prev, eventType: type }))}
                      className="h-4 w-4 accent-[#0EA5E9]"
                    />
                    <span className="text-xs font-bold text-[#F1F5F9]">
                      {EVENT_TITLE[type]}
                      <span className="ml-1 font-medium text-[#64748B]">
                        ({type === 'assembleia' ? '1 dia' : '3 dias'})
                      </span>
                    </span>
                  </label>
                ))}
              </div>
              <p className="mt-1 text-[10px] text-[#64748B]">
                No congresso a lista de passageiros sai com sexta, sábado e domingo.
              </p>
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Data</Label>
              <Input
                type="date"
                value={form.date}
                onChange={(e) => setForm((prev) => ({ ...prev, date: e.target.value }))}
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Assentos</Label>
              <Input
                type="number"
                value={form.seats}
                onChange={(e) => setForm((prev) => ({ ...prev, seats: Number(e.target.value) }))}
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Custo do ônibus (R$)</Label>
              <Input
                type="number"
                value={form.busTotal}
                onChange={(e) => {
                  const busTotal = Number(e.target.value);
                  setForm((prev) => ({
                    ...prev,
                    busTotal,
                    seatPrice: prev.seatPrice || suggestSeatPrice(busTotal, prev.seats),
                  }));
                }}
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Valor por assento (R$)</Label>
              <Input
                type="number"
                value={form.seatPrice}
                onChange={(e) => setForm((prev) => ({ ...prev, seatPrice: Number(e.target.value) }))}
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
              <p className="mt-1 text-[10px] text-[#64748B]">
                Sugestão: {formatBRL(suggestSeatPrice(form.busTotal, form.seats))} (arredonda para cima, para sobrar)
              </p>
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Quem recebe (Assistente)
              </Label>
              <select
                value={form.collectorId}
                onChange={(e) => setForm((prev) => ({ ...prev, collectorId: e.target.value }))}
                className="mt-1 h-8 w-full rounded-lg border border-[#1E293B] bg-[#0B1220] px-2 text-xs text-white"
              >
                <option value="">Selecione...</option>
                {responsibleOptions.collector.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
              {!responsibleOptions.collector.length && (
                <p className="mt-1 text-[10px] font-bold text-amber-400">
                  Nenhum Assistente designado em Publicadores.
                </p>
              )}
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Quem deposita (Super. de ônibus)
              </Label>
              <select
                value={form.depositorId}
                onChange={(e) => setForm((prev) => ({ ...prev, depositorId: e.target.value }))}
                className="mt-1 h-8 w-full rounded-lg border border-[#1E293B] bg-[#0B1220] px-2 text-xs text-white"
              >
                <option value="">Selecione...</option>
                {responsibleOptions.depositor
                  .filter((option) => option.id !== form.collectorId)
                  .map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
              </select>
              {!responsibleOptions.depositor.length && (
                <p className="mt-1 text-[10px] font-bold text-amber-400">
                  Nenhum Super. de ônibus designado em Publicadores.
                </p>
              )}
            </div>
          </div>

          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button
              variant="outline"
              onClick={() => setArrangementDialog({ open: false, edit: null })}
              className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
            >
              Cancelar
            </Button>
            <Button
              onClick={submitArrangement}
              disabled={
                saving ||
                !responsibleOptions.collector.length ||
                !responsibleOptions.depositor.length ||
                !form.collectorId ||
                !form.depositorId
              }
              title="É preciso ter Assistente e Super. de ônibus designados e escolher os dois responsáveis"
              className="h-9 gap-2 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7] disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: participante avulso ===== */}
      <Dialog open={avulsoOpen} onOpenChange={setAvulsoOpen}>
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">Quem não é publicador</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Nome</Label>
              <Input
                value={avulsoForm.name}
                onChange={(e) => setAvulsoForm((prev) => ({ ...prev, name: e.target.value }))}
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Telefone (opcional)</Label>
              <Input
                value={avulsoForm.phone}
                onChange={(e) => setAvulsoForm((prev) => ({ ...prev, phone: e.target.value }))}
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            {canSeeCpf && (
              <div>
                <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">CPF (opcional)</Label>
                <Input
                  value={avulsoForm.cpf}
                  onChange={(e) => setAvulsoForm((prev) => ({ ...prev, cpf: cpfMask(e.target.value) }))}
                  placeholder="000.000.000-00"
                  inputMode="numeric"
                  className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
                />
              </div>
            )}
          </div>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button variant="outline" onClick={() => setAvulsoOpen(false)} className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]">
              Cancelar
            </Button>
            <Button onClick={addAvulso} className="h-9 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7]">
              Adicionar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: receber pagamento ===== */}
      <Dialog open={Boolean(paymentTarget)} onOpenChange={(open) => !open && setPaymentTarget(null)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">Receber de {paymentTarget?.name}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Valor recebido (R$)</Label>
              <Input
                value={payForm.amount}
                onChange={(e) =>
                  setPayForm((prev) => ({ ...prev, amount: formatMoneyInput(e.target.value) }))
                }
                inputMode="decimal"
                placeholder="0,00"
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
              {paymentTarget && (
                <p className="mt-1 text-[10px] text-[#64748B]">
                  Saldo atual: {formatBRL(participantBalance(paymentTarget, selected?.seatPrice ?? 0))}
                </p>
              )}
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Forma</Label>
              <select
                value={payForm.method}
                onChange={(e) => setPayForm((prev) => ({ ...prev, method: e.target.value as BusPaymentMethod }))}
                className="mt-1 h-8 w-full rounded-lg border border-[#1E293B] bg-[#0B1220] px-2 text-xs text-white"
              >
                {Object.entries(PAYMENT_METHOD_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Quem recebeu</Label>
              <select
                value={payForm.receivedById}
                onChange={(e) => setPayForm((prev) => ({ ...prev, receivedById: e.target.value }))}
                className="mt-1 h-8 w-full rounded-lg border border-[#1E293B] bg-[#0B1220] px-2 text-xs text-white"
              >
                {receiverOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
                {payForm.receivedById &&
                  !receiverOptions.some((option) => option.id === payForm.receivedById) && (
                    <option value={payForm.receivedById}>
                      {receiverName(payForm.receivedById) || 'Responsável'}
                    </option>
                  )}
              </select>
            </div>
          </div>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button variant="outline" onClick={() => setPaymentTarget(null)} className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]">
              Cancelar
            </Button>
            <Button onClick={registerPayment} disabled={saving} className="h-9 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7]">
              Confirmar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: donativo ===== */}
      <Dialog open={donationOpen} onOpenChange={(open) => !open && setDonationOpen(false)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">Registrar donativo</DialogTitle>
          </DialogHeader>
          <p className="text-[11px] leading-relaxed text-[#94A3B8]">
            Valor extra para o custo do ônibus. Não é cobrado de nenhum passageiro e não gera
            saldo nem crédito para ninguém.
          </p>
          <div className="space-y-3">
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Valor do donativo (R$)
              </Label>
              <Input
                value={donationForm.amount}
                onChange={(e) =>
                  setDonationForm((prev) => ({ ...prev, amount: formatMoneyInput(e.target.value) }))
                }
                inputMode="decimal"
                placeholder="0,00"
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Doador (opcional)
              </Label>
              <Input
                value={donationForm.donorName}
                onChange={(e) =>
                  setDonationForm((prev) => ({ ...prev, donorName: e.target.value }))
                }
                placeholder="Quem está ajudando"
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
              <p className="mt-1 text-[10px] text-[#64748B]">
                Em branco, o recibo mostra “Doador anônimo”.
              </p>
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Forma
              </Label>
              <select
                value={donationForm.method}
                onChange={(e) =>
                  setDonationForm((prev) => ({ ...prev, method: e.target.value as BusPaymentMethod }))
                }
                className="mt-1 h-8 w-full rounded-lg border border-[#1E293B] bg-[#0B1220] px-2 text-xs text-white"
              >
                {Object.entries(PAYMENT_METHOD_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Quem recebeu
              </Label>
              <select
                value={donationForm.receivedById}
                onChange={(e) =>
                  setDonationForm((prev) => ({ ...prev, receivedById: e.target.value }))
                }
                className="mt-1 h-8 w-full rounded-lg border border-[#1E293B] bg-[#0B1220] px-2 text-xs text-white"
              >
                {receiverOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
                {donationForm.receivedById &&
                  !receiverOptions.some((option) => option.id === donationForm.receivedById) && (
                    <option value={donationForm.receivedById}>
                      {receiverName(donationForm.receivedById) || 'Responsável'}
                    </option>
                  )}
              </select>
            </div>
          </div>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button
              variant="outline"
              onClick={() => setDonationOpen(false)}
              className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
            >
              Cancelar
            </Button>
            <Button
              onClick={registerDonation}
              disabled={saving}
              className="h-9 bg-emerald-600 text-xs font-bold text-white hover:bg-emerald-700"
            >
              Confirmar donativo
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: cancelar donativo ===== */}
      <Dialog
        open={Boolean(donationToRemove)}
        onOpenChange={(open) => !open && setDonationToRemove(null)}
      >
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">Cancelar donativo?</DialogTitle>
          </DialogHeader>
          <p className="text-xs leading-relaxed text-[#94A3B8]">
            O valor sai do arrecadado e do caixa. O recibo fica no histórico, riscado e com a
            observação “RECIBO CANCELADO”.
          </p>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button
              variant="outline"
              onClick={() => setDonationToRemove(null)}
              className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
            >
              Voltar
            </Button>
            <Button
              onClick={() => removeDonation(donationToRemove!)}
              disabled={saving}
              className="h-9 bg-red-600 text-xs font-bold text-white hover:bg-red-700"
            >
              Confirmar cancelamento
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: cancelar repasse ===== */}
      <Dialog
        open={Boolean(transferToCancel)}
        onOpenChange={(open) => !open && setTransferToCancel(null)}
      >
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">Cancelar repasse?</DialogTitle>
          </DialogHeader>
          <p className="text-xs leading-relaxed text-[#94A3B8]">
            O valor volta para quem entregou e sai de quem recebeu. Os recibos cobertos por
            este repasse ficam liberados para um novo repasse. O recibo REP continua no
            histórico, riscado e com a observação “RECIBO CANCELADO”.
          </p>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button
              variant="outline"
              onClick={() => setTransferToCancel(null)}
              className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
            >
              Voltar
            </Button>
            <Button
              onClick={() => cancelTransfer(transferToCancel!)}
              disabled={saving}
              className="h-9 bg-red-600 text-xs font-bold text-white hover:bg-red-700"
            >
              Confirmar cancelamento
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: pagamentos do participante ===== */}
      {(() => {
        if (!paymentsTarget) return null;
        const current = participants.find((p) => p.id === paymentsTarget.id);
        const payments = [...(current?.payments ?? paymentsTarget.payments ?? [])].sort(
          (a, b) => (b.date || '').localeCompare(a.date || ''),
        );
        return (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) {
                setPaymentsTarget(null);
                setRemovePaymentId(null);
              }
            }}
          >
            <DialogContent className="bg-[#0F172A] sm:max-w-md">
              <DialogHeader>
                <DialogTitle className="text-white">
                  Pagamentos de {current?.name || paymentsTarget.name}
                </DialogTitle>
              </DialogHeader>
              <div className="max-h-[340px] space-y-2 overflow-y-auto pr-1">
                {payments.map((pay) => (
                  <div key={pay.id} className="rounded-lg border border-[#1E293B] bg-[#0B1220] p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p
                          className={`text-xs font-bold ${pay.canceled ? 'text-[#64748B] line-through' : 'text-white'}`}
                        >
                          {pay.receiptNo} · {formatBRL(pay.amount)}
                        </p>
                        <p className="text-[10px] text-[#64748B]">
                          {formatDateTimeBR(pay.date)} · {PAYMENT_METHOD_LABEL[pay.method]}
                        </p>
                        <p className="text-[10px] text-[#64748B]">
                          Recebido por {pay.receivedByName || 'Responsável'}
                        </p>
                      </div>
                      {pay.canceled ? (
                        <span className="rounded bg-[#1E293B] px-2 py-1 text-[9px] font-bold uppercase text-[#64748B]">
                          Removido
                        </span>
                      ) : canEdit ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setRemovePaymentId(pay.id)}
                          className="h-7 border-red-900/60 text-[10px] font-bold text-red-400 hover:text-red-300"
                        >
                          Remover
                        </Button>
                      ) : null}
                    </div>
                    {removePaymentId === pay.id && (
                      <div className="mt-3 rounded-lg border border-red-900/60 bg-red-950/30 p-3">
                        <p className="text-[11px] leading-relaxed text-[#FCA5A5]">
                          Remover este recebimento? O valor sai do total pago e do caixa. O recibo
                          fica cancelado no histórico. Se o dinheiro já foi repassado ou depositado,
                          confira o caixa depois.
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Button
                            size="sm"
                            onClick={() => removePayment(paymentsTarget.id, pay.id)}
                            disabled={saving}
                            className="h-7 bg-red-600 text-[10px] font-bold text-white hover:bg-red-700"
                          >
                            Confirmar remoção
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setRemovePaymentId(null)}
                            className="h-7 text-[10px] text-[#94A3B8]"
                          >
                            Voltar
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <DialogFooter className="border-[#1E293B] bg-transparent">
                <Button
                  variant="outline"
                  onClick={() => {
                    setPaymentsTarget(null);
                    setRemovePaymentId(null);
                  }}
                  className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
                >
                  Fechar
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      })()}

      {/* ===== Diálogo: desistência ===== */}
      <Dialog open={Boolean(desistTarget)} onOpenChange={(open) => !open && setDesistTarget(null)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-white">{desistTarget?.name} desistiu</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-[#94A3B8]">
            {desistTarget && participantPaid(desistTarget) > 0
              ? `Já pagou ${formatBRL(participantPaid(desistTarget))}. O que fazer com esse valor?`
              : 'Nenhum valor pago. O assento será liberado.'}
          </p>
          <DialogFooter className="flex-col gap-2 border-[#1E293B] bg-transparent sm:flex-col">
            {desistTarget && participantPaid(desistTarget) > 0 ? (
              <>
                <Button
                  onClick={() => markDesistente('refund')}
                  className="h-9 w-full bg-red-600 text-xs font-bold text-white hover:bg-red-700"
                >
                  Devolver {formatBRL(participantPaid(desistTarget))} (gera comprovante)
                </Button>
                <Button
                  onClick={() => markDesistente('retain')}
                  variant="outline"
                  className="h-9 w-full border-[#1E293B] text-xs font-bold text-[#94A3B8]"
                >
                  Não devolver (valor fica no caixa)
                </Button>
              </>
            ) : (
              <Button
                onClick={() => markDesistente('remove')}
                className="h-9 w-full bg-red-600 text-xs font-bold text-white hover:bg-red-700"
              >
                Remover do arranjo
              </Button>
            )}
            <Button variant="ghost" onClick={() => setDesistTarget(null)} className="h-9 w-full text-xs text-[#64748B]">
              Cancelar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: reativar participante ===== */}
      <Dialog
        open={Boolean(reactivateTarget)}
        onOpenChange={(open) => !open && setReactivateTarget(null)}
      >
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">
              Reativar {reactivateTarget?.name}?
            </DialogTitle>
          </DialogHeader>
          <p className="text-xs leading-relaxed text-[#94A3B8]">
            Ele volta para a lista como participante ativo. Os recebimentos dele serão
            cancelados e as devoluções removidas; o saldo passa a ser o valor normal do
            assento, sem crédito de teste. Os recibos cancelados continuam no histórico.
          </p>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button
              variant="outline"
              onClick={() => setReactivateTarget(null)}
              className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
            >
              Cancelar
            </Button>
            <Button
              onClick={reactivateParticipant}
              disabled={saving}
              className="h-9 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7]"
            >
              Reativar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: corrigir valor do depósito ===== */}
      <Dialog open={Boolean(depositEdit)} onOpenChange={(open) => !open && setDepositEdit(null)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">Corrigir valor do depósito</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-[11px] leading-relaxed text-[#94A3B8]">
              Recibo <span className="font-bold text-white">{depositEdit?.receiptNo}</span>. O número do
              recibo não muda; só o valor que conta no caixa e no total depositado. Use quando o
              depósito saiu maior por causa de lançamento de teste.
            </p>
            <div>
              <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                Valor depositado (R$)
              </Label>
              <Input
                value={depositEdit?.amount ?? ''}
                onChange={(e) =>
                  setDepositEdit((prev) =>
                    prev ? { ...prev, amount: formatMoneyInput(e.target.value) } : prev,
                  )
                }
                inputMode="decimal"
                className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
            <p className="text-[10px] text-[#64748B]">
              Em mãos de quem depositou hoje:{' '}
              <span className="font-bold text-[#0EA5E9]">
                {formatBRL(hands.find((h) => h.id === selected?.depositorId)?.amount ?? 0)}
              </span>
            </p>
          </div>
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button
              variant="outline"
              onClick={() => setDepositEdit(null)}
              className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
            >
              Cancelar
            </Button>
            <Button
              onClick={saveDepositAmount}
              disabled={saving}
              className="h-9 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7]"
            >
              Salvar valor
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: depósito ===== */}
      <Dialog open={depositOpen} onOpenChange={setDepositOpen}>
        <DialogContent className="bg-[#0F172A] sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-white">Registrar depósito</DialogTitle>
          </DialogHeader>
          {(() => {
            const depositor = hands.find((h) => h.id === selected?.depositorId);
            return (
              <div className="space-y-3">
                <div className="rounded-lg bg-[#0B1220] px-3 py-2">
                  <p className="text-[10px] uppercase tracking-widest text-[#64748B]">Valor a depositar</p>
                  <p className="text-lg font-black text-[#0EA5E9]">{formatBRL(depositor?.amount ?? 0)}</p>
                  <p className="mt-1 text-[10px] text-[#94A3B8]">
                    Depositante:{' '}
                    <span className="font-bold text-white">
                      {depositor?.name || nameOf(selected?.depositorId) || '—'}
                    </span>
                  </p>
                  <p className="text-[10px] text-[#64748B]">Nome de quem está com o valor em mãos.</p>
                </div>
                <div>
                  <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">Referência / banco</Label>
                  <Input
                    value={depForm.bankRef}
                    onChange={(e) => setDepForm((prev) => ({ ...prev, bankRef: e.target.value }))}
                    placeholder="Comprovante, agência, data..."
                    className="mt-1 border-[#1E293B] bg-[#0B1220] text-xs text-white"
                  />
                </div>
                <div>
                  <Label className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">
                    Foto do comprovante (obrigatória)
                  </Label>
                  <label className="mt-1 flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-[#1E293B] bg-[#0B1220] px-3 py-4 text-[11px] text-[#94A3B8] hover:border-[#0EA5E9]">
                    {depForm.processing ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" /> Processando foto...
                      </>
                    ) : depForm.photo ? (
                      <>
                        <CheckCircle2 className="h-4 w-4 text-emerald-400" /> Foto anexada — toque para trocar
                      </>
                    ) : (
                      <>
                        <Upload className="h-4 w-4" /> Anexar foto do comprovante
                      </>
                    )}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => handlePhoto(e.target.files?.[0])}
                    />
                  </label>
                </div>
              </div>
            );
          })()}
          <DialogFooter className="border-[#1E293B] bg-transparent">
            <Button variant="outline" onClick={() => setDepositOpen(false)} className="h-9 border-[#1E293B] text-xs font-bold text-[#94A3B8]">
              Cancelar
            </Button>
            <Button onClick={registerDeposit} disabled={saving} className="h-9 bg-[#0EA5E9] text-xs font-bold text-white hover:bg-[#0284C7]">
              Confirmar depósito
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: recibo emitido ===== */}
      <Dialog open={Boolean(receipt)} onOpenChange={(open) => !open && setReceipt(null)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-white">
              {receipt ? `${KIND_LABEL[receipt.kind]} registrado` : ''}
            </DialogTitle>
          </DialogHeader>
          {receipt && (
            <div className="space-y-1 rounded-lg bg-[#0B1220] px-3 py-3 text-xs">
              <p className="font-bold text-white">{receipt.receiptNo}</p>
              <p className="text-[#94A3B8]">Valor: {formatBRL(receipt.amount)}</p>
              <p className="text-[#64748B]">
                Código de autenticação: <span className="font-bold text-[#0EA5E9]">{receipt.authCode}</span>
              </p>
            </div>
          )}
          <DialogFooter className="flex-col gap-2 border-[#1E293B] bg-transparent sm:flex-col">
            <Button
              onClick={() => receipt && runReceipt(receipt, 'whatsapp')}
              className="h-9 w-full gap-2 bg-emerald-600 text-xs font-bold text-white hover:bg-emerald-700"
            >
              <MessageCircle className="h-4 w-4" /> Enviar no WhatsApp
            </Button>
            <div className="flex w-full gap-2">
              <Button
                variant="outline"
                onClick={() => receipt && runReceipt(receipt, 'download')}
                className="h-9 flex-1 gap-2 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
              >
                <Download className="h-4 w-4" /> PDF
              </Button>
              <Button
                variant="outline"
                onClick={() => receipt && runReceipt(receipt, 'print')}
                className="h-9 flex-1 gap-2 border-[#1E293B] text-xs font-bold text-[#94A3B8]"
              >
                <Printer className="h-4 w-4" /> Imprimir
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: foto do comprovante ===== */}
      <Dialog open={Boolean(photoView)} onOpenChange={(open) => !open && setPhotoView(null)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-white">Comprovante do depósito</DialogTitle>
          </DialogHeader>
          {photoView && <img src={photoView} alt="Comprovante" className="max-h-[60vh] w-full rounded-lg object-contain" />}
        </DialogContent>
      </Dialog>

      {/* ===== Diálogo: excluir arranjo (somente dono) ===== */}
      <Dialog open={deleteOpen} onOpenChange={(open) => !open && setDeleteOpen(false)}>
        <DialogContent className="bg-[#0F172A] sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-white">Excluir arranjo?</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-300">
              <p className="font-bold">{selected?.title}</p>
              <p className="mt-1 text-[#94A3B8]">
                Apaga participantes, pagamentos, repasses, depósitos e fotos dos comprovantes.
                Não há como desfazer.
              </p>
            </div>
            <div className="space-y-1">
              <Label className="text-[11px] text-[#94A3B8]">
                Digite <span className="font-bold text-white">EXCLUIR</span> para confirmar
              </Label>
              <Input
                value={deleteConfirm}
                onChange={(e) => setDeleteConfirm(e.target.value)}
                placeholder="EXCLUIR"
                className="h-9 border-[#1E293B] bg-[#0B1220] text-xs text-white"
              />
            </div>
          </div>
          <DialogFooter className="flex-col gap-2 border-[#1E293B] bg-transparent sm:flex-col">
            <Button
              onClick={removeArrangement}
              disabled={deleting || deleteConfirm.trim().toUpperCase() !== 'EXCLUIR'}
              className="h-9 w-full gap-2 bg-red-600 text-xs font-bold text-white hover:bg-red-700"
            >
              {deleting && <Loader2 className="h-4 w-4 animate-spin" />}
              <Trash2 className="h-4 w-4" /> Excluir definitivamente
            </Button>
            <Button
              variant="ghost"
              onClick={() => setDeleteOpen(false)}
              className="h-9 w-full text-xs text-[#64748B]"
            >
              Cancelar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SummaryCard({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: 'ok' | 'warn';
}) {
  return (
    <div className="rounded-xl border border-[#1E293B] bg-[#0F172A] px-4 py-3">
      <p className="text-[10px] font-bold uppercase tracking-widest text-[#64748B]">{label}</p>
      <p className="mt-1 text-lg font-black text-white">{value}</p>
      {hint && (
        <p className={`mt-0.5 text-[10px] font-medium ${tone === 'warn' ? 'text-amber-400' : tone === 'ok' ? 'text-emerald-400' : 'text-[#64748B]'}`}>
          {hint}
        </p>
      )}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-[11px] font-bold uppercase tracking-wide transition-colors ${
        active ? 'bg-[#0EA5E9]/10 text-[#0EA5E9]' : 'text-[#64748B] hover:text-[#F1F5F9]'
      }`}
    >
      {icon}
      {children}
    </button>
  );
}
