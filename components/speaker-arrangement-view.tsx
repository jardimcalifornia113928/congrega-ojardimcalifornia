'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  Check,
  ClipboardCopy,
  Loader2,
  MessageCircle,
  Mic,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Share2,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { db } from '@/lib/firebase';
import { useAuth } from '@/components/auth-provider';
import { handleFirestoreError, OperationType } from '@/lib/firebase-utils';
import { collection, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { TALK_THEMES } from '@/lib/talk-themes';
import type { Publisher } from '@/lib/types';
import { formatPhone } from '@/lib/phone';
import {
  buildConfirmationMessage,
  buildDesignationMessage,
  buildReminderMessage,
  formatTalkTime,
  whatsAppUrl,
} from '@/lib/speaker-messages';

/**
 * A tela tem duas caixas, ambas lendo e gravando `weekend_meetings/<segunda>`
 * (sem coleção nova nas regras do Firestore):
 *
 * - Oradores Convidados: quem vem falar aqui (visitingSpeaker, talkTheme...).
 * - Oradores Locais Enviados: quem sai para outra congregação
 *   (outgoingSpeaker, outgoingTalkTheme, outgoingCongregation...).
 */
interface SpeakerRow {
  /** ID do documento: segunda-feira da semana (YYYY-MM-DD) */
  monday: string;
  /** Data do discurso; se vazia, é derivada da semana */
  date: string;
  speaker: string;
  congregation: string;
  outline: string;
  contact: string;
  /** ISO de quando a confirmação foi aberta/enviada */
  confirmationSentAt: string;
  /** ISO de quando o lembrete foi enviado */
  reminderSentAt: string;
  /** ID do publicador, só no orador local enviado */
  speakerId?: string;
  /** WhatsApp do irmão designado, só no orador local enviado */
  speakerContact?: string;
  /** ISO de quando o irmão designado foi avisado */
  speakerNotifiedAt?: string;
  /** Horário do discurso na congregação de destino */
  time?: string;
}

type Direction = 'incoming' | 'outgoing';

type IncomingForm = {
  date: string;
  speaker: string;
  congregation: string;
  outline: string;
  contact: string;
};

type OutgoingForm = {
  date: string;
  time: string;
  speakerId: string;
  speaker: string;
  speakerContact: string;
  congregation: string;
  outline: string;
  contact: string;
};

type MessageKind = 'designation' | 'confirmation' | 'reminder';
type MessageStatus = 'sent' | 'due' | 'scheduled' | 'past';

const emptyIncoming: IncomingForm = {
  date: '',
  speaker: '',
  congregation: '',
  outline: '',
  contact: '',
};

const emptyOutgoing: OutgoingForm = {
  date: '',
  time: '',
  speakerId: '',
  speaker: '',
  speakerContact: '',
  congregation: '',
  outline: '',
  contact: '',
};

const pad = (n: number) => String(n).padStart(2, '0');

function toISO(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function todayISO(): string {
  return toISO(new Date());
}

function parseISO(iso: string): Date | null {
  const [y, m, d] = (iso || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

/** Data do discurso -> segunda-feira da mesma semana. */
function mondayOfDate(iso: string): string {
  const date = parseISO(iso);
  if (!date) return iso;
  const day = date.getDay(); // 0 = domingo
  date.setDate(date.getDate() + (day === 0 ? -6 : 1 - day));
  return toISO(date);
}

/** Segunda-feira da semana -> data do Fim de semana configurada. */
function talkDateOfMonday(monday: string, weekendDay: number): string {
  const date = parseISO(monday);
  if (!date) return monday;
  const offset = weekendDay === 0 ? 6 : weekendDay === 6 ? 5 : weekendDay - 1;
  date.setDate(date.getDate() + offset);
  return toISO(date);
}

function addDaysISO(iso: string, days: number): string {
  const date = parseISO(iso);
  if (!date) return iso;
  date.setDate(date.getDate() + days);
  return toISO(date);
}

/** Próxima data do Fim de semana a partir de hoje. */
function nextWeekendDate(weekendDay: number): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = (weekendDay - today.getDay() + 7) % 7;
  const next = new Date(today);
  next.setDate(next.getDate() + diff);
  return toISO(next);
}

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

/** Datas YYYY-MM-DD são formatadas como dia local, sem passar por UTC. */
function formatDate(iso: string): string {
  const date = parseISO(iso);
  if (!date) return '—';
  return `${WEEKDAYS[date.getDay()]}, ${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/** Versão curta: "seg, 01/12". */
function formatShortDate(iso: string): string {
  const date = parseISO(iso);
  if (!date) return '—';
  return `${WEEKDAYS[date.getDay()]}, ${pad(date.getDate())}/${pad(date.getMonth() + 1)}`;
}

function publisherName(publisher: Publisher): string {
  return [publisher.firstName, publisher.middleName, publisher.lastName]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * sent     -> mensagem registrada como enviada
 * due      -> já passou da data de envio e ainda não foi registrada
 * scheduled-> ainda não chegou a data de envio
 * past     -> o discurso já aconteceu e a mensagem não foi registrada
 */
function messageStatus(
  sentAt: string,
  dueDate: string,
  talkDate: string,
  today: string,
): MessageStatus {
  if (sentAt) return 'sent';
  if (talkDate < today) return 'past';
  if (today >= dueDate) return 'due';
  return 'scheduled';
}

const STATUS_LABEL: Record<MessageStatus, string> = {
  sent: 'Enviada',
  due: 'Pendente',
  scheduled: 'Prevista',
  past: 'Passada',
};

export function SpeakerArrangementView() {
  const { user } = useAuth();
  const [incoming, setIncoming] = useState<SpeakerRow[]>([]);
  const [outgoing, setOutgoing] = useState<SpeakerRow[]>([]);
  const [publishers, setPublishers] = useState<Publisher[]>([]);
  const [weekendDay, setWeekendDay] = useState(6);
  const [weekendTime, setWeekendTime] = useState('');
  const [congregationName, setCongregationName] = useState('Congregação Jardim Califórnia');
  const [isLoading, setIsLoading] = useState(true);

  // Caixa 1: oradores convidados
  const [incomingFilter, setIncomingFilter] = useState<'all' | 'pending'>('all');
  const [isIncomingDialogOpen, setIsIncomingDialogOpen] = useState(false);
  const [editingIncomingMonday, setEditingIncomingMonday] = useState<string | null>(null);
  const [incomingForm, setIncomingForm] = useState<IncomingForm>(emptyIncoming);
  const [isSavingIncoming, setIsSavingIncoming] = useState(false);

  // Caixa 2: oradores locais enviados
  const [outgoingFilter, setOutgoingFilter] = useState<'all' | 'pending'>('all');
  const [isOutgoingDialogOpen, setIsOutgoingDialogOpen] = useState(false);
  const [editingOutgoingMonday, setEditingOutgoingMonday] = useState<string | null>(null);
  const [outgoingForm, setOutgoingForm] = useState<OutgoingForm>(emptyOutgoing);
  const [isSavingOutgoing, setIsSavingOutgoing] = useState(false);

  // Mensagens e remoção
  const [sendTarget, setSendTarget] = useState<{ direction: Direction; entry: SpeakerRow } | null>(
    null,
  );
  const [sendKind, setSendKind] = useState<MessageKind>('confirmation');
  const [messageText, setMessageText] = useState('');
  const [copied, setCopied] = useState(false);
  const [canShare, setCanShare] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ direction: Direction; entry: SpeakerRow } | null>(
    null,
  );

  const today = todayISO();

  // Web Share API: no celular abre a folha de compartilhamento (WhatsApp, etc.).
  useEffect(() => {
    setCanShare(typeof navigator !== 'undefined' && typeof navigator.share === 'function');
  }, []);

  useEffect(() => {
    if (!user) {
      setIncoming([]);
      setOutgoing([]);
      setIsLoading(false);
      return;
    }

    // Dia/horário do Fim de semana e nome da congregação vêm dos Parâmetros.
    const unsubSettings = onSnapshot(
      doc(db, 'settings', `congregation_${user.uid}`),
      (snap) => {
        const data = snap.data() || {};
        if (typeof data.weekendDay === 'number') setWeekendDay(data.weekendDay);
        if (typeof data.weekendTime === 'string') setWeekendTime(data.weekendTime);
        if (typeof data.congregationName === 'string' && data.congregationName.trim()) {
          setCongregationName(data.congregationName.trim());
        }
      },
      (error: unknown) => {
        console.error('Speaker settings fetch error:', error);
      },
    );

    // Só entram na lista os irmãos marcados em Publicadores › Designação ›
    // Fim de semana › "Orador fora" (é a designação de quem fala fora).
    const unsubPublishers = onSnapshot(
      collection(db, 'publishers'),
      (snap) => {
        const list = snap.docs
          .map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }) as Publisher)
          .filter(
            (publisher) =>
              publisher.status === 'ativo' &&
              (publisher.designations || []).includes('Fim de semana::Orador fora'),
          )
          .sort((a, b) => publisherName(a).localeCompare(publisherName(b)));
        setPublishers(list);
      },
      (error: unknown) => {
        console.error('Publishers fetch error:', error);
      },
    );

    // Fonte única: a tela Fim de semana. Cada semana pode ter um convidado e um enviado.
    const unsubMeetings = onSnapshot(
      collection(db, 'weekend_meetings'),
      (snapshot) => {
        const incomingList: SpeakerRow[] = [];
        const outgoingList: SpeakerRow[] = [];

        snapshot.docs.forEach((docSnap) => {
          const data = docSnap.data() as Record<string, unknown>;
          const str = (value: unknown) => (typeof value === 'string' ? value : '');

          const visitingSpeaker = str(data.visitingSpeaker);
          if (visitingSpeaker.trim()) {
            incomingList.push({
              monday: docSnap.id,
              date: str(data.speakerArrangementDate),
              speaker: visitingSpeaker,
              congregation: str(data.visitingSpeakerCongregation),
              outline: str(data.talkTheme),
              contact: str(data.visitingSpeakerContact),
              confirmationSentAt: str(data.confirmationSentAt),
              reminderSentAt: str(data.reminderSentAt),
            });
          }

          const outgoingSpeaker = str(data.outgoingSpeaker);
          if (outgoingSpeaker.trim()) {
            outgoingList.push({
              monday: docSnap.id,
              date: str(data.outgoingDate),
              speaker: outgoingSpeaker,
              speakerId: str(data.outgoingSpeakerId),
              speakerContact: str(data.outgoingSpeakerContact),
              speakerNotifiedAt: str(data.outgoingSpeakerNotifiedAt),
              time: str(data.outgoingTime),
              congregation: str(data.outgoingCongregation),
              outline: str(data.outgoingTalkTheme),
              contact: str(data.outgoingContact),
              confirmationSentAt: str(data.outgoingConfirmationSentAt),
              reminderSentAt: str(data.outgoingReminderSentAt),
            });
          }
        });

        setIncoming(incomingList);
        setOutgoing(outgoingList);
        setIsLoading(false);
      },
      (error: unknown) => {
        console.error('Speaker arrangements fetch error:', error);
        setIsLoading(false);
        handleFirestoreError(error, OperationType.LIST, 'weekend_meetings');
      },
    );

    return () => {
      unsubSettings();
      unsubPublishers();
      unsubMeetings();
    };
  }, [user]);

  const resolvedDate = (entry: SpeakerRow) =>
    entry.date || talkDateOfMonday(entry.monday, weekendDay);

  const sortRows = (rows: SpeakerRow[]) =>
    [...rows].sort((a, b) => {
      const byDate = resolvedDate(a).localeCompare(resolvedDate(b));
      return byDate !== 0 ? byDate : a.speaker.localeCompare(b.speaker);
    });

  const sortedIncoming = useMemo(
    () => sortRows(incoming),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [incoming, weekendDay],
  );

  const sortedOutgoing = useMemo(
    () => sortRows(outgoing),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [outgoing, weekendDay],
  );

  /** Status das duas mensagens de uma linha. */
  const messageInfo = (entry: SpeakerRow) => {
    const talkDate = resolvedDate(entry);
    const confirmationDate = entry.monday;
    const reminderDate = addDaysISO(entry.monday, 4); // sexta-feira da semana
    return {
      talkDate,
      confirmationDate,
      reminderDate,
      confirmation: messageStatus(entry.confirmationSentAt, confirmationDate, talkDate, today),
      reminder: messageStatus(entry.reminderSentAt, reminderDate, talkDate, today),
      /** Aviso ao irmão designado: fica pendente desde o cadastro até ser registrado. */
      designation: (entry.speakerNotifiedAt
        ? 'sent'
        : talkDate < today
          ? 'past'
          : 'due') as MessageStatus,
    };
  };

  const dueOf = (rows: SpeakerRow[], direction: Direction) =>
    rows.filter((entry) => {
      const info = messageInfo(entry);
      if (direction === 'outgoing') return info.designation === 'due' || info.reminder === 'due';
      return info.confirmation === 'due' || info.reminder === 'due';
    });

  const pendingOf = (rows: SpeakerRow[], direction: Direction) =>
    rows.filter((entry) => {
      const info = messageInfo(entry);
      if (info.talkDate < today) return false;
      if (direction === 'outgoing') {
        return info.designation !== 'sent' || info.reminder !== 'sent';
      }
      return info.confirmation !== 'sent' || info.reminder !== 'sent';
    });

  const dueIncoming = dueOf(sortedIncoming, 'incoming');
  const dueOutgoing = dueOf(sortedOutgoing, 'outgoing');
  const pendingIncoming = pendingOf(sortedIncoming, 'incoming');
  const pendingOutgoing = pendingOf(sortedOutgoing, 'outgoing');

  const visibleIncoming = incomingFilter === 'pending' ? pendingIncoming : sortedIncoming;
  const visibleOutgoing = outgoingFilter === 'pending' ? pendingOutgoing : sortedOutgoing;

  const nextIncomingMonday = useMemo(
    () => sortedIncoming.find((entry) => resolvedDate(entry) >= today)?.monday ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sortedIncoming, today],
  );

  const nextOutgoingMonday = useMemo(
    () => sortedOutgoing.find((entry) => resolvedDate(entry) >= today)?.monday ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sortedOutgoing, today],
  );

  // ===== Cadastro: orador convidado =====

  const openNewIncoming = () => {
    setEditingIncomingMonday(null);
    setIncomingForm({ ...emptyIncoming, date: nextWeekendDate(weekendDay) });
    setIsIncomingDialogOpen(true);
  };

  const openEditIncoming = (entry: SpeakerRow) => {
    setEditingIncomingMonday(entry.monday);
    setIncomingForm({
      date: resolvedDate(entry),
      speaker: entry.speaker,
      congregation: entry.congregation,
      outline: entry.outline,
      contact: entry.contact,
    });
    setIsIncomingDialogOpen(true);
  };

  const handleIncomingSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!user) return;
    if (!incomingForm.date || !incomingForm.speaker.trim()) {
      toast.error('Informe a data e o orador visitante.');
      return;
    }

    const monday = mondayOfDate(incomingForm.date);
    const conflict = incoming.find(
      (entry) => entry.monday === monday && entry.monday !== editingIncomingMonday,
    );
    if (conflict) {
      toast.error(
        `Já existe orador nessa semana (${formatDate(resolvedDate(conflict))}). Edite a linha existente.`,
      );
      return;
    }

    setIsSavingIncoming(true);
    const toastId = toast.loading(
      editingIncomingMonday ? 'Atualizando orador...' : 'Adicionando orador...',
    );
    const now = new Date().toISOString();
    const original = editingIncomingMonday
      ? incoming.find((entry) => entry.monday === editingIncomingMonday)
      : undefined;
    const dateChanged = Boolean(original) && resolvedDate(original!) !== incomingForm.date;
    const movingWeek = Boolean(editingIncomingMonday) && editingIncomingMonday !== monday;

    try {
      // Mudou de semana: limpa o orador da semana antiga, sem apagar o resto da programação.
      if (movingWeek) {
        await setDoc(
          doc(db, 'weekend_meetings', editingIncomingMonday!),
          {
            visitingSpeaker: '',
            visitingSpeakerCongregation: '',
            visitingSpeakerContact: '',
            speakerArrangementDate: '',
            confirmationSentAt: '',
            reminderSentAt: '',
            updatedAt: now,
          },
          { merge: true },
        );
      }

      await setDoc(
        doc(db, 'weekend_meetings', monday),
        {
          visitingSpeaker: incomingForm.speaker.trim(),
          visitingSpeakerCongregation: incomingForm.congregation.trim(),
          visitingSpeakerContact: incomingForm.contact.trim(),
          talkTheme: incomingForm.outline,
          speakerArrangementDate: incomingForm.date,
          ...(dateChanged && !movingWeek ? { confirmationSentAt: '', reminderSentAt: '' } : {}),
          weekMonday: monday,
          updatedAt: now,
        },
        { merge: true },
      );

      setIsIncomingDialogOpen(false);
      setIncomingForm(emptyIncoming);
      setEditingIncomingMonday(null);
      toast.success(editingIncomingMonday ? 'Orador atualizado!' : 'Orador adicionado!', {
        id: toastId,
      });
    } catch (error) {
      console.error('Save incoming speaker error:', error);
      toast.error('Erro ao salvar o orador.', { id: toastId });
      handleFirestoreError(error, OperationType.WRITE, `weekend_meetings/${monday}`);
    } finally {
      setIsSavingIncoming(false);
    }
  };

  // ===== Cadastro: orador local enviado =====

  const openNewOutgoing = () => {
    setEditingOutgoingMonday(null);
    setOutgoingForm({ ...emptyOutgoing, date: nextWeekendDate(weekendDay) });
    setIsOutgoingDialogOpen(true);
  };

  const openEditOutgoing = (entry: SpeakerRow) => {
    setEditingOutgoingMonday(entry.monday);
    setOutgoingForm({
      date: resolvedDate(entry),
      time: entry.time || '',
      speakerId: entry.speakerId || '',
      speaker: entry.speaker,
      speakerContact: entry.speakerContact || '',
      congregation: entry.congregation,
      outline: entry.outline,
      contact: entry.contact,
    });
    setIsOutgoingDialogOpen(true);
  };

  const handleOutgoingSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!user) return;
    if (!outgoingForm.date || !outgoingForm.speaker.trim()) {
      toast.error('Informe a data e o orador local.');
      return;
    }

    const monday = mondayOfDate(outgoingForm.date);
    const conflict = outgoing.find(
      (entry) => entry.monday === monday && entry.monday !== editingOutgoingMonday,
    );
    if (conflict) {
      toast.error(
        `Já existe orador enviado nessa semana (${formatDate(resolvedDate(conflict))}). Edite a linha existente.`,
      );
      return;
    }

    setIsSavingOutgoing(true);
    const toastId = toast.loading(
      editingOutgoingMonday ? 'Atualizando orador enviado...' : 'Adicionando orador enviado...',
    );
    const now = new Date().toISOString();
    const original = editingOutgoingMonday
      ? outgoing.find((entry) => entry.monday === editingOutgoingMonday)
      : undefined;
    const dateChanged = Boolean(original) && resolvedDate(original!) !== outgoingForm.date;
    const movingWeek = Boolean(editingOutgoingMonday) && editingOutgoingMonday !== monday;

    try {
      if (movingWeek) {
        await setDoc(
          doc(db, 'weekend_meetings', editingOutgoingMonday!),
          {
            outgoingSpeaker: '',
            outgoingSpeakerId: '',
            outgoingSpeakerContact: '',
            outgoingSpeakerNotifiedAt: '',
            outgoingCongregation: '',
            outgoingTalkTheme: '',
            outgoingContact: '',
            outgoingDate: '',
            outgoingTime: '',
            outgoingConfirmationSentAt: '',
            outgoingReminderSentAt: '',
            updatedAt: now,
          },
          { merge: true },
        );
      }

      await setDoc(
        doc(db, 'weekend_meetings', monday),
        {
          outgoingSpeaker: outgoingForm.speaker.trim(),
          outgoingSpeakerId: outgoingForm.speakerId,
          outgoingSpeakerContact: outgoingForm.speakerContact.trim(),
          outgoingCongregation: outgoingForm.congregation.trim(),
          outgoingContact: outgoingForm.contact.trim(),
          outgoingTalkTheme: outgoingForm.outline,
          outgoingDate: outgoingForm.date,
          outgoingTime: outgoingForm.time,
          ...(dateChanged && !movingWeek
            ? {
                outgoingSpeakerNotifiedAt: '',
                outgoingConfirmationSentAt: '',
                outgoingReminderSentAt: '',
              }
            : {}),
          weekMonday: monday,
          updatedAt: now,
        },
        { merge: true },
      );

      setIsOutgoingDialogOpen(false);
      setOutgoingForm(emptyOutgoing);
      setEditingOutgoingMonday(null);
      toast.success(editingOutgoingMonday ? 'Orador enviado atualizado!' : 'Orador enviado adicionado!', {
        id: toastId,
      });
    } catch (error) {
      console.error('Save outgoing speaker error:', error);
      toast.error('Erro ao salvar o orador enviado.', { id: toastId });
      handleFirestoreError(error, OperationType.WRITE, `weekend_meetings/${monday}`);
    } finally {
      setIsSavingOutgoing(false);
    }
  };

  // ===== Remoção =====

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const { direction, entry } = deleteTarget;
    const toastId = toast.loading('Removendo orador...');
    try {
      const payload =
        direction === 'incoming'
          ? {
              visitingSpeaker: '',
              visitingSpeakerCongregation: '',
              visitingSpeakerContact: '',
              speakerArrangementDate: '',
              confirmationSentAt: '',
              reminderSentAt: '',
            }
          : {
              outgoingSpeaker: '',
              outgoingSpeakerId: '',
              outgoingSpeakerContact: '',
              outgoingSpeakerNotifiedAt: '',
              outgoingCongregation: '',
              outgoingTalkTheme: '',
              outgoingContact: '',
              outgoingDate: '',
              outgoingTime: '',
              outgoingConfirmationSentAt: '',
              outgoingReminderSentAt: '',
            };

      // Remove só o orador daquela semana; o restante da programação fica.
      await setDoc(
        doc(db, 'weekend_meetings', entry.monday),
        { ...payload, updatedAt: new Date().toISOString() },
        { merge: true },
      );
      setDeleteTarget(null);
      toast.success('Orador removido!', { id: toastId });
    } catch (error) {
      console.error('Delete speaker error:', error);
      toast.error('Erro ao remover o orador.', { id: toastId });
      handleFirestoreError(error, OperationType.WRITE, `weekend_meetings/${entry.monday}`);
    }
  };

  // ===== Mensagens =====

  const openSendDialog = (direction: Direction, entry: SpeakerRow, kind?: MessageKind) => {
    const info = messageInfo(entry);
    const defaultKind: MessageKind =
      kind ??
      (direction === 'outgoing'
        ? entry.speakerNotifiedAt
          ? 'reminder'
          : 'designation'
        : info.confirmation !== 'sent'
          ? 'confirmation'
          : 'reminder');
    setSendTarget({ direction, entry });
    setSendKind(defaultKind);
  };

  const liveSendTarget = sendTarget
    ? {
        direction: sendTarget.direction,
        entry:
          (sendTarget.direction === 'incoming' ? incoming : outgoing).find(
            (entry) => entry.monday === sendTarget.entry.monday,
          ) ?? sendTarget.entry,
      }
    : null;

  // Texto sempre regenerado ao abrir/trocar de mensagem (o usuário pode editar depois).
  useEffect(() => {
    if (!sendTarget) {
      setMessageText('');
      return;
    }
    const entry = sendTarget.entry;
    const date = resolvedDate(entry);

    if (sendTarget.direction === 'incoming') {
      const data = {
        speaker: entry.speaker,
        date,
        time: weekendTime,
        outline: entry.outline,
        congregationName,
      };
      setMessageText(
        sendKind === 'confirmation' ? buildConfirmationMessage(data) : buildReminderMessage(data),
      );
    } else {
      // Para o irmão designado, a designação e o lembrete usam o mesmo texto.
      setMessageText(
        buildDesignationMessage({
          speaker: entry.speaker,
          congregation: entry.congregation,
          date,
          time: entry.time || '',
          outline: entry.outline,
          contact: entry.contact,
        }),
      );
    }
    setCopied(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendTarget, sendKind, weekendTime, congregationName, weekendDay]);

  const sendInfo = liveSendTarget ? messageInfo(liveSendTarget.entry) : null;

  const currentSentAt = !liveSendTarget
    ? ''
    : sendKind === 'designation'
      ? liveSendTarget.entry.speakerNotifiedAt ?? ''
      : sendKind === 'confirmation'
        ? liveSendTarget.entry.confirmationSentAt
        : liveSendTarget.entry.reminderSentAt;

  const markMessage = async (kind: MessageKind, sentAt: string) => {
    if (!liveSendTarget) return;
    const { direction, entry } = liveSendTarget;
    const field =
      kind === 'designation'
        ? 'outgoingSpeakerNotifiedAt'
        : direction === 'incoming'
          ? kind === 'confirmation'
            ? 'confirmationSentAt'
            : 'reminderSentAt'
          : kind === 'confirmation'
            ? 'outgoingConfirmationSentAt'
            : 'outgoingReminderSentAt';

    try {
      await setDoc(
        doc(db, 'weekend_meetings', entry.monday),
        { [field]: sentAt, updatedAt: new Date().toISOString() },
        { merge: true },
      );
      if (sentAt) {
        toast.success(
          kind === 'designation'
            ? 'Aviso ao irmão marcado como enviado.'
            : kind === 'confirmation'
              ? 'Confirmação marcada como enviada.'
              : 'Lembrete marcado como enviado.',
        );
      } else {
        toast.success('Registro de envio desfeito.');
      }
    } catch (error) {
      console.error('Mark message error:', error);
      toast.error('Erro ao registrar o envio.');
      handleFirestoreError(error, OperationType.WRITE, `weekend_meetings/${entry.monday}`);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(messageText);
      setCopied(true);
      toast.success('Mensagem copiada!');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Não foi possível copiar. Selecione o texto manualmente.');
    }
  };

  const handleShare = async () => {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return;
    try {
      await navigator.share({ text: messageText });
    } catch (error) {
      if ((error as { name?: string })?.name !== 'AbortError') {
        toast.error('Não foi possível compartilhar a mensagem.');
      }
    }
  };

  // Para o orador enviado, tudo vai para o WhatsApp do irmão designado.
  const waContact =
    liveSendTarget?.direction === 'outgoing'
      ? liveSendTarget.entry.speakerContact
      : liveSendTarget?.entry.contact;

  const waLink =
    liveSendTarget && messageText && waContact ? whatsAppUrl(waContact, messageText) : null;

  // ===== Linha da tabela =====

  const rowSummary = (entry: SpeakerRow, direction: Direction) => {
    const info = messageInfo(entry);

    if (direction === 'outgoing') {
      if (info.designation === 'due') return { text: 'Aviso pendente', tone: 'warn' as const };
      if (info.reminder === 'due') return { text: 'Lembrete pendente', tone: 'warn' as const };
      if (info.talkDate < today) {
        return info.designation === 'sent' || info.reminder === 'sent'
          ? { text: 'Avisos registrados', tone: 'ok' as const }
          : { text: 'Discurso passado', tone: 'muted' as const };
      }
      if (info.reminder === 'scheduled') {
        return { text: `Lembrete ${formatShortDate(info.reminderDate)}`, tone: 'muted' as const };
      }
      return { text: 'Avisos enviados', tone: 'ok' as const };
    }

    if (info.confirmation === 'due') return { text: 'Confirmação pendente', tone: 'warn' as const };
    if (info.reminder === 'due') return { text: 'Lembrete pendente', tone: 'warn' as const };
    if (info.talkDate < today) {
      return info.confirmation === 'sent' || info.reminder === 'sent'
        ? { text: 'Mensagens registradas', tone: 'ok' as const }
        : { text: 'Discurso passado', tone: 'muted' as const };
    }
    if (info.confirmation === 'scheduled') {
      return {
        text: `Confirmação ${formatShortDate(info.confirmationDate)}`,
        tone: 'muted' as const,
      };
    }
    if (info.reminder === 'scheduled') {
      return { text: `Lembrete ${formatShortDate(info.reminderDate)}`, tone: 'muted' as const };
    }
    return { text: 'Mensagens enviadas', tone: 'ok' as const };
  };

  const renderTable = (direction: Direction, rows: SpeakerRow[], nextMonday: string | null) => {
    const isIncoming = direction === 'incoming';
    return (
      <div className="max-h-[280px] overflow-auto overscroll-contain">
        <table className={cn('w-full', isIncoming ? 'min-w-[1000px]' : 'min-w-[1040px]')}>
          <thead className="sticky top-0 z-10 bg-[#16213A]">
            <tr className="border-b border-[#1E293B]/50">
              <th className="h-12 px-5 text-left text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                <CalendarDays className="h-3 w-3 inline mr-1.5 text-[#0EA5E9]" />
                Data
              </th>
              <th className="h-12 px-5 text-left text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                {isIncoming ? 'Orador Visitante (Recebido)' : 'Orador Local'}
              </th>
              {!isIncoming && (
                <th className="h-12 px-5 text-left text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                  WhatsApp do Designado
                </th>
              )}
              <th className="h-12 px-5 text-left text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                {isIncoming ? 'Congregação de Origem' : 'Congregação de Destino'}
              </th>
              <th className="h-12 px-5 text-left text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                Nº e Tema do Esboço
              </th>
              {isIncoming && (
                <th className="h-12 px-5 text-left text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                  Contato (WhatsApp)
                </th>
              )}
              <th className="h-12 px-5 text-right text-[10px] font-black uppercase tracking-wider text-[#94A3B8] whitespace-nowrap">
                Ações
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((entry) => {
              const date = resolvedDate(entry);
              const isNext = entry.monday === nextMonday;
              const summary = rowSummary(entry, direction);
              return (
                <tr
                  key={entry.monday}
                  className={cn(
                    'h-14 border-b border-[#1E293B]/30 last:border-b-0 transition-colors hover:bg-[#1E293B]/20',
                    isNext && 'bg-[#0EA5E9]/[0.04]',
                  )}
                >
                  <td className="px-5 py-3 whitespace-nowrap">
                    <div className="flex items-center gap-2">
                      <span className="text-[12px] font-bold text-white">{formatDate(date)}</span>
                      {isNext && (
                        <span className="rounded-md bg-[#0EA5E9]/15 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider text-[#0EA5E9]">
                          Próximo
                        </span>
                      )}
                    </div>
                    {!isIncoming && entry.time && (
                      <p className="mt-0.5 text-[10px] font-bold text-[#64748B]">
                        {formatTalkTime(entry.time)}
                      </p>
                    )}
                  </td>
                  <td className="px-5 py-3">
                    <span className="text-[12px] font-bold text-white">{entry.speaker || '—'}</span>
                  </td>
                  {!isIncoming && (
                    <td className="px-5 py-3 whitespace-nowrap">
                      <button
                        onClick={() => openSendDialog('outgoing', entry)}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition-colors',
                          entry.speakerContact
                            ? 'border-[#0EA5E9]/20 bg-[#0EA5E9]/10 text-[#38BDF8] hover:bg-[#0EA5E9]/20'
                            : 'border-[#1E293B] bg-[#1E293B]/30 text-[#64748B] hover:bg-[#1E293B]',
                        )}
                        title={`Enviar a designação para ${entry.speaker || 'o irmão'}`}
                      >
                        <MessageCircle className="h-3.5 w-3.5 shrink-0" />
                        {entry.speakerContact || 'Sem contato'}
                      </button>
                      <p
                        className={cn(
                          'mt-1 text-[9px] font-black uppercase tracking-wider',
                          summary.tone === 'warn' && 'text-amber-400',
                          summary.tone === 'ok' && 'text-emerald-400',
                          summary.tone === 'muted' && 'text-[#64748B]',
                        )}
                      >
                        {summary.text}
                      </p>
                    </td>
                  )}
                  <td className="px-5 py-3">
                    <span className="text-[12px] font-medium text-[#94A3B8]">
                      {entry.congregation || '—'}
                    </span>
                  </td>
                  <td className="px-5 py-3">
                    <span className="text-[12px] font-medium text-[#94A3B8]">
                      {entry.outline || '—'}
                    </span>
                  </td>
                  {isIncoming && (
                    <td className="px-5 py-3 whitespace-nowrap">
                      <button
                        onClick={() => openSendDialog(direction, entry)}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition-colors',
                          entry.contact
                            ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                            : 'border-[#1E293B] bg-[#1E293B]/30 text-[#64748B] hover:bg-[#1E293B]',
                        )}
                        title={`Abrir mensagem para ${entry.speaker || 'o orador'}`}
                      >
                        <MessageCircle className="h-3.5 w-3.5 shrink-0" />
                        {entry.contact || 'Sem contato'}
                      </button>
                      <p
                        className={cn(
                          'mt-1 text-[9px] font-black uppercase tracking-wider',
                          summary.tone === 'warn' && 'text-amber-400',
                          summary.tone === 'ok' && 'text-emerald-400',
                          summary.tone === 'muted' && 'text-[#64748B]',
                        )}
                      >
                        {summary.text}
                      </p>
                    </td>
                  )}
                  <td className="px-5 py-3">
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() =>
                          isIncoming ? openEditIncoming(entry) : openEditOutgoing(entry)
                        }
                        className="h-8 w-8 text-[#64748B] hover:text-[#0EA5E9]"
                        title="Editar orador"
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setDeleteTarget({ direction, entry })}
                        className="h-8 w-8 text-[#64748B] hover:text-red-500"
                        title="Remover orador"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  /**
   * Versão em cartões para celular e tablet em retrato: a tabela larga só
   * aparece a partir de lg, onde há espaço para todas as colunas.
   */
  const renderCards = (direction: Direction, rows: SpeakerRow[], nextMonday: string | null) => {
    const isIncoming = direction === 'incoming';
    return (
      <div className="space-y-3 p-4 xl:hidden">
        {rows.map((entry) => {
          const date = resolvedDate(entry);
          const isNext = entry.monday === nextMonday;
          const summary = rowSummary(entry, direction);
          return (
            <div
              key={entry.monday}
              className={cn(
                'rounded-2xl border border-[#1E293B] bg-[#0B1220]/60 p-4',
                isNext && 'border-[#0EA5E9]/30 bg-[#0EA5E9]/[0.04]',
              )}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-black text-white">{formatDate(date)}</span>
                    {isNext && (
                      <span className="rounded-md bg-[#0EA5E9]/15 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider text-[#0EA5E9]">
                        Próximo
                      </span>
                    )}
                  </div>
                  {!isIncoming && entry.time && (
                    <p className="mt-0.5 text-[11px] font-bold text-[#64748B]">
                      {formatTalkTime(entry.time)}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() =>
                      isIncoming ? openEditIncoming(entry) : openEditOutgoing(entry)
                    }
                    className="h-9 w-9 text-[#64748B] hover:text-[#0EA5E9]"
                    title="Editar orador"
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setDeleteTarget({ direction, entry })}
                    className="h-9 w-9 text-[#64748B] hover:text-red-500"
                    title="Remover orador"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              <div className="mt-3 space-y-0.5">
                <p className="text-sm font-black text-white">{entry.speaker || '—'}</p>
                <p className="text-[11px] font-bold text-[#94A3B8]">{entry.congregation || '—'}</p>
                <p className="text-[11px] font-medium text-[#64748B]">{entry.outline || '—'}</p>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  onClick={() => openSendDialog(direction, entry)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-[11px] font-bold transition-colors',
                    (isIncoming ? entry.contact : entry.speakerContact)
                      ? isIncoming
                        ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300'
                        : 'border-[#0EA5E9]/20 bg-[#0EA5E9]/10 text-[#38BDF8]'
                      : 'border-[#1E293B] bg-[#1E293B]/30 text-[#64748B]',
                  )}
                  title={
                    isIncoming
                      ? `Abrir mensagem para ${entry.speaker || 'o orador'}`
                      : `Enviar mensagem para ${entry.speaker || 'o irmão'}`
                  }
                >
                  <MessageCircle className="h-3.5 w-3.5" />
                  {isIncoming
                    ? entry.contact || 'Sem contato'
                    : entry.speakerContact || 'Sem contato'}
                </button>
              </div>

              <p
                className={cn(
                  'mt-2 text-[9px] font-black uppercase tracking-wider',
                  summary.tone === 'warn' && 'text-amber-400',
                  summary.tone === 'ok' && 'text-emerald-400',
                  summary.tone === 'muted' && 'text-[#64748B]',
                )}
              >
                {summary.text}
              </p>
            </div>
          );
        })}
      </div>
    );
  };

  const renderEmpty = (direction: Direction, filtered: boolean) => (
    <div className="flex flex-col items-center justify-center py-14 text-center px-6">
      <div className="h-14 w-14 rounded-2xl bg-[#1E293B]/50 flex items-center justify-center mb-4">
        {direction === 'incoming' ? (
          <Mic className="h-7 w-7 text-[#64748B]" />
        ) : (
          <Send className="h-7 w-7 text-[#64748B]" />
        )}
      </div>
      <h3 className="text-base font-black text-white">
        {filtered
          ? 'Nenhuma mensagem pendente'
          : direction === 'incoming'
            ? 'Nenhum orador convidado'
            : 'Nenhum orador enviado'}
      </h3>
      <p className="text-xs text-[#64748B] font-bold max-w-md mt-1">
        {filtered
          ? 'Todos os oradores futuros já estão com as mensagens registradas.'
          : direction === 'incoming'
            ? 'As semanas aparecem aqui quando têm orador visitante na tela Fim de semana.'
            : 'Cadastre o irmão que vai falar em outra congregação para acompanhar data, destino e tema.'}
      </p>
      {!filtered && (
        <Button
          onClick={direction === 'incoming' ? openNewIncoming : openNewOutgoing}
          variant="outline"
          className="mt-5 h-10 border-[#0EA5E9]/20 text-[#0EA5E9] hover:bg-[#0EA5E9]/10 font-bold px-6 rounded-xl text-xs"
        >
          <Plus className="h-3.5 w-3.5 mr-1.5" />
          {direction === 'incoming' ? 'Adicionar orador' : 'Adicionar enviado'}
        </Button>
      )}
    </div>
  );

  const renderSectionHeader = (
    direction: Direction,
    count: number,
    dueCount: number,
    onNew: () => void,
  ) => {
    const isIncoming = direction === 'incoming';
    return (
      <div className="flex flex-col gap-3 border-b border-[#1E293B]/50 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#0EA5E9]/10">
            {isIncoming ? (
              <Mic className="h-4 w-4 text-[#0EA5E9]" />
            ) : (
              <Send className="h-4 w-4 text-[#0EA5E9]" />
            )}
          </div>
          <div>
            <h2 className="text-sm font-black text-white">
              {isIncoming ? 'Oradores Convidados' : 'Oradores Locais Enviados'}
            </h2>
            <p className="text-[11px] font-bold text-[#64748B]">
              {isIncoming
                ? 'Quem vem falar na nossa congregação.'
                : 'Irmãos nossos que vão falar em outras congregações.'}
              {count > 0 && ` · ${count} ${count === 1 ? 'registro' : 'registros'}`}
              {dueCount > 0 && (
                <span className="text-amber-400"> · {dueCount} com mensagem pendente</span>
              )}
            </p>
          </div>
        </div>
        <Button
          onClick={onNew}
          className="h-10 shrink-0 bg-[#0EA5E9] hover:bg-blue-700 text-white font-bold rounded-xl shadow-lg shadow-blue-600/20 px-6 text-xs"
        >
          <Plus className="h-3.5 w-3.5 mr-1.5" />
          {isIncoming ? 'Novo Orador' : 'Novo Enviado'}
        </Button>
      </div>
    );
  };

  const renderBanner = (direction: Direction, dueCount: number, onShow: () => void) =>
    dueCount > 0 ? (
      <div className="m-4 flex flex-col gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/10 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <p className="text-xs font-black text-amber-200">
              {dueCount === 1
                ? '1 orador esperando mensagem'
                : `${dueCount} oradores esperando mensagem`}
            </p>
            <p className="mt-0.5 text-[11px] font-medium text-amber-200/70">
              {direction === 'incoming'
                ? 'Confirmação na segunda e lembrete na sexta. Abra o WhatsApp de cada orador abaixo.'
                : 'Envie a designação ao irmão e repita o mesmo aviso como lembrete na sexta.'}
            </p>
          </div>
        </div>
        <button
          onClick={onShow}
          className="shrink-0 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-[11px] font-bold text-amber-200 transition-colors hover:bg-amber-500/20"
        >
          Mostrar pendentes
        </button>
      </div>
    ) : null;

  const renderFilters = (
    filter: 'all' | 'pending',
    onChange: (value: 'all' | 'pending') => void,
    total: number,
    pending: number,
  ) => (
    <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
      {(
        [
          { id: 'all' as const, label: `Todas (${total})` },
          { id: 'pending' as const, label: `Pendentes (${pending})` },
        ]
      ).map((item) => (
        <button
          key={item.id}
          onClick={() => onChange(item.id)}
          className={cn(
            'h-9 rounded-xl px-4 text-[11px] font-bold transition-all outline-none whitespace-nowrap',
            filter === item.id
              ? 'border border-[#0EA5E9]/30 bg-[#0EA5E9]/15 text-[#0EA5E9] shadow-sm'
              : 'border border-[#1E293B] bg-[#1E293B]/50 text-[#94A3B8] hover:bg-[#1E293B] hover:text-[#F1F5F9]',
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-black text-white tracking-tight mb-1">Arranjo de Oradores</h1>
        <p className="text-xs text-[#94A3B8] font-bold">
          Oradores convidados e irmãos enviados a outras congregações, com as mensagens de
          confirmação e lembrete.
        </p>
      </div>

      {!weekendTime && !isLoading && (sortedIncoming.length > 0 || sortedOutgoing.length > 0) && (
        <p className="text-[10px] font-bold text-amber-400/80">
          Horário do Fim de semana não está definido em Parâmetros — as mensagens dos convidados
          sairão sem o horário.
        </p>
      )}

      {/* Caixa 1: oradores convidados */}
      <Card className="bg-[#0F172A] border-[#1E293B] shadow-sm rounded-3xl overflow-hidden">
        {renderSectionHeader('incoming', sortedIncoming.length, dueIncoming.length, openNewIncoming)}
        <CardContent className="p-0">
          {renderBanner('incoming', dueIncoming.length, () => setIncomingFilter('pending'))}
          {renderFilters(
            incomingFilter,
            setIncomingFilter,
            sortedIncoming.length,
            pendingIncoming.length,
          )}
          {isLoading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="h-6 w-6 animate-spin text-[#0EA5E9]" />
            </div>
          ) : visibleIncoming.length === 0 ? (
            renderEmpty('incoming', incomingFilter === 'pending')
          ) : (
            <>
              {renderCards('incoming', visibleIncoming, nextIncomingMonday)}
              <div className="hidden xl:block">
                {renderTable('incoming', visibleIncoming, nextIncomingMonday)}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Caixa 2: oradores locais enviados */}
      <Card className="bg-[#0F172A] border-[#1E293B] shadow-sm rounded-3xl overflow-hidden">
        {renderSectionHeader('outgoing', sortedOutgoing.length, dueOutgoing.length, openNewOutgoing)}
        <CardContent className="p-0">
          {renderBanner('outgoing', dueOutgoing.length, () => setOutgoingFilter('pending'))}
          {renderFilters(
            outgoingFilter,
            setOutgoingFilter,
            sortedOutgoing.length,
            pendingOutgoing.length,
          )}
          {isLoading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="h-6 w-6 animate-spin text-[#0EA5E9]" />
            </div>
          ) : visibleOutgoing.length === 0 ? (
            renderEmpty('outgoing', outgoingFilter === 'pending')
          ) : (
            <>
              {renderCards('outgoing', visibleOutgoing, nextOutgoingMonday)}
              <div className="hidden xl:block">
                {renderTable('outgoing', visibleOutgoing, nextOutgoingMonday)}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <p className="text-[10px] font-bold uppercase tracking-wider text-[#64748B]">
        Salvar aqui atualiza a tela Fim de semana da semana correspondente.
      </p>

      {/* Dialog: orador convidado */}
      <Dialog
        open={isIncomingDialogOpen}
        onOpenChange={(open) => !open && setIsIncomingDialogOpen(false)}
      >
        <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto bg-[#0F172A] border-none rounded-[32px] p-5 sm:p-8 shadow-xl shadow-black/30">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black text-white tracking-tight">
              {editingIncomingMonday ? 'Editar Orador Convidado' : 'Novo Orador Convidado'}
            </DialogTitle>
            <p className="text-[#94A3B8] font-bold text-sm">
              Os dados abaixo são os mesmos da tela Fim de semana.
            </p>
          </DialogHeader>
          <form onSubmit={handleIncomingSubmit} className="py-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                  Data do discurso
                </Label>
                <Input
                  type="date"
                  value={incomingForm.date}
                  onChange={(e) =>
                    setIncomingForm((prev) => ({ ...prev, date: e.target.value }))
                  }
                  className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white [color-scheme:dark]"
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                  Contato (WhatsApp)
                </Label>
                <Input
                  value={incomingForm.contact}
                  onChange={(e) =>
                    setIncomingForm((prev) => ({
                      ...prev,
                      contact: formatPhone(e.target.value),
                    }))
                  }
                  placeholder="(22) 99999-0000"
                  inputMode="tel"
                  className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                Orador Visitante (Recebido)
              </Label>
              <Input
                value={incomingForm.speaker}
                onChange={(e) =>
                  setIncomingForm((prev) => ({ ...prev, speaker: e.target.value }))
                }
                placeholder="Nome do orador"
                className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white"
                autoFocus
              />
            </div>

            <div className="space-y-1.5">
              <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                Congregação de Origem
              </Label>
              <Input
                value={incomingForm.congregation}
                onChange={(e) =>
                  setIncomingForm((prev) => ({ ...prev, congregation: e.target.value }))
                }
                placeholder="Ex.: Congregação Parque das Flores"
                className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white"
              />
            </div>

            <div className="space-y-1.5">
              <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                Nº e Tema do Esboço
              </Label>
              <Select
                value={incomingForm.outline || '__none__'}
                onValueChange={(value) =>
                  setIncomingForm((prev) => ({
                    ...prev,
                    outline: !value || value === '__none__' ? '' : String(value),
                  }))
                }
              >
                <SelectTrigger className="h-11 w-full rounded-xl border-[#1E293B]/50 bg-[#1E293B]/50 px-3 text-xs font-medium text-white">
                  <SelectValue>
                    {(value) =>
                      !value || value === '__none__' ? 'Selecione o tema...' : String(value)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Selecione o tema...</SelectItem>
                  {incomingForm.outline && !TALK_THEMES.includes(incomingForm.outline) && (
                    <SelectItem value={incomingForm.outline}>{incomingForm.outline}</SelectItem>
                  )}
                  {TALK_THEMES.map((theme) => (
                    <SelectItem key={theme} value={theme}>
                      {theme}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <DialogFooter className="pt-4 gap-3 sm:justify-start">
              <Button
                type="submit"
                disabled={isSavingIncoming || !incomingForm.date || !incomingForm.speaker.trim()}
                className="bg-[#0EA5E9] hover:bg-blue-700 text-white font-bold h-11 rounded-xl px-8 flex-1"
              >
                {isSavingIncoming ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : editingIncomingMonday ? (
                  'Salvar'
                ) : (
                  'Adicionar'
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsIncomingDialogOpen(false)}
                className="border-[#1E293B] text-[#94A3B8] h-11 rounded-xl px-8"
              >
                Cancelar
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dialog: orador local enviado */}
      <Dialog
        open={isOutgoingDialogOpen}
        onOpenChange={(open) => !open && setIsOutgoingDialogOpen(false)}
      >
        <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto bg-[#0F172A] border-none rounded-[32px] p-5 sm:p-8 shadow-xl shadow-black/30">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black text-white tracking-tight">
              {editingOutgoingMonday ? 'Editar Orador Enviado' : 'Novo Orador Enviado'}
            </DialogTitle>
            <p className="text-[#94A3B8] font-bold text-sm">
              Irmão da nossa congregação que vai falar em outra.
            </p>
          </DialogHeader>
          <form onSubmit={handleOutgoingSubmit} className="py-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                  Data do discurso
                </Label>
                <Input
                  type="date"
                  value={outgoingForm.date}
                  onChange={(e) =>
                    setOutgoingForm((prev) => ({ ...prev, date: e.target.value }))
                  }
                  className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white [color-scheme:dark]"
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                  Horário do discurso
                </Label>
                <Input
                  type="time"
                  value={outgoingForm.time}
                  onChange={(e) =>
                    setOutgoingForm((prev) => ({ ...prev, time: e.target.value }))
                  }
                  className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white [color-scheme:dark]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                Orador Local
              </Label>
              <Select
                value={outgoingForm.speakerId || '__none__'}
                onValueChange={(value) => {
                  const id = !value || value === '__none__' ? '' : String(value);
                  if (!id) {
                    setOutgoingForm((prev) => ({
                      ...prev,
                      speakerId: '',
                      speaker: '',
                      speakerContact: '',
                    }));
                    return;
                  }
                  const publisher = publishers.find((item) => item.id === id);
                  setOutgoingForm((prev) => ({
                    ...prev,
                    speakerId: id,
                    speaker: publisher ? publisherName(publisher) : prev.speaker,
                    speakerContact: publisher?.phone
                      ? formatPhone(publisher.phone)
                      : prev.speakerContact,
                  }));
                }}
              >
                <SelectTrigger className="h-11 w-full rounded-xl border-[#1E293B]/50 bg-[#1E293B]/50 px-3 text-xs font-medium text-white">
                  <SelectValue>
                    {(value) =>
                      !value || value === '__none__'
                        ? 'Selecione o irmão...'
                        : outgoingForm.speaker || 'Orador atual'
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Selecione o irmão...</SelectItem>
                  {outgoingForm.speakerId &&
                    !publishers.some((publisher) => publisher.id === outgoingForm.speakerId) && (
                      <SelectItem value={outgoingForm.speakerId}>
                        {outgoingForm.speaker || 'Orador atual'}
                      </SelectItem>
                    )}
                  {publishers.map((publisher) => (
                    <SelectItem key={publisher.id} value={publisher.id}>
                      {publisherName(publisher)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[10px] font-bold text-[#64748B]">
                Só aparecem irmãos marcados em Publicadores › Designação › Fim de semana › Orador
                fora.
              </p>
              {publishers.length === 0 && (
                <p className="text-[10px] font-bold text-amber-400">
                  Nenhum irmão com essa designação. Marque em Publicadores › Designação › Fim de
                  semana.
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                  WhatsApp do Designado
                </Label>
                <Input
                  value={outgoingForm.speakerContact}
                  onChange={(e) =>
                    setOutgoingForm((prev) => ({
                      ...prev,
                      speakerContact: formatPhone(e.target.value),
                    }))
                  }
                  placeholder="(22) 99999-0000"
                  inputMode="tel"
                  className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white"
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                  Contato Congregação
                </Label>
                <Input
                  value={outgoingForm.contact}
                  onChange={(e) =>
                    setOutgoingForm((prev) => ({
                      ...prev,
                      contact: formatPhone(e.target.value),
                    }))
                  }
                  placeholder="(22) 3322-9000"
                  inputMode="tel"
                  className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                Congregação de Destino
              </Label>
              <Input
                value={outgoingForm.congregation}
                onChange={(e) =>
                  setOutgoingForm((prev) => ({ ...prev, congregation: e.target.value }))
                }
                placeholder="Ex.: Congregação Centro"
                className="h-11 bg-[#1E293B]/50 border-[#1E293B]/50 rounded-xl text-white"
              />
            </div>

            <div className="space-y-1.5">
              <Label className="text-[10px] font-black uppercase tracking-widest text-[#64748B]">
                Nº e Tema do Esboço
              </Label>
              <Select
                value={outgoingForm.outline || '__none__'}
                onValueChange={(value) =>
                  setOutgoingForm((prev) => ({
                    ...prev,
                    outline: !value || value === '__none__' ? '' : String(value),
                  }))
                }
              >
                <SelectTrigger className="h-11 w-full rounded-xl border-[#1E293B]/50 bg-[#1E293B]/50 px-3 text-xs font-medium text-white">
                  <SelectValue>
                    {(value) =>
                      !value || value === '__none__' ? 'Selecione o tema...' : String(value)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Selecione o tema...</SelectItem>
                  {outgoingForm.outline && !TALK_THEMES.includes(outgoingForm.outline) && (
                    <SelectItem value={outgoingForm.outline}>{outgoingForm.outline}</SelectItem>
                  )}
                  {TALK_THEMES.map((theme) => (
                    <SelectItem key={theme} value={theme}>
                      {theme}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <DialogFooter className="pt-4 gap-3 sm:justify-start">
              <Button
                type="submit"
                disabled={
                  isSavingOutgoing || !outgoingForm.date || !outgoingForm.speaker.trim()
                }
                className="bg-[#0EA5E9] hover:bg-blue-700 text-white font-bold h-11 rounded-xl px-8 flex-1"
              >
                {isSavingOutgoing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : editingOutgoingMonday ? (
                  'Salvar'
                ) : (
                  'Adicionar'
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsOutgoingDialogOpen(false)}
                className="border-[#1E293B] text-[#94A3B8] h-11 rounded-xl px-8"
              >
                Cancelar
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dialog: mensagem de WhatsApp */}
      <Dialog open={!!sendTarget} onOpenChange={(open) => !open && setSendTarget(null)}>
        <DialogContent className="sm:max-w-xl max-h-[90dvh] overflow-y-auto bg-[#0F172A] border-none rounded-[32px] p-5 sm:p-7 shadow-xl shadow-black/30">
          <DialogHeader>
            <DialogTitle className="text-xl font-black text-white tracking-tight">
              {liveSendTarget?.direction === 'outgoing'
                ? sendKind === 'designation'
                  ? `Designação para ${liveSendTarget.entry.speaker || 'o irmão'}`
                  : `Lembrete para ${liveSendTarget.entry.speaker || 'o irmão'}`
                : `Mensagem para ${liveSendTarget?.entry.speaker || 'o orador'}`}
            </DialogTitle>
            <p className="text-[11px] font-bold text-[#94A3B8]">
              O WhatsApp aberto é o do aparelho que está usando o sistema (PC ou celular). O texto
              vai pronto — você só confirma o envio.
            </p>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-2 pt-4">
            {(liveSendTarget?.direction === 'outgoing'
              ? (['designation', 'reminder'] as MessageKind[])
              : (['confirmation', 'reminder'] as MessageKind[])
            ).map((kind) => {
              const status =
                kind === 'designation'
                  ? sendInfo?.designation
                  : kind === 'confirmation'
                    ? sendInfo?.confirmation
                    : sendInfo?.reminder;
              const dueDate =
                kind === 'designation'
                  ? null
                  : kind === 'confirmation'
                    ? sendInfo?.confirmationDate
                    : sendInfo?.reminderDate;
              const label =
                kind === 'designation'
                  ? 'Designação'
                  : kind === 'confirmation'
                    ? 'Confirmação'
                    : 'Lembrete';
              return (
                <button
                  key={kind}
                  onClick={() => setSendKind(kind)}
                  className={cn(
                    'rounded-xl border px-3 py-2.5 text-left transition-colors',
                    sendKind === kind
                      ? 'border-[#0EA5E9]/40 bg-[#0EA5E9]/10'
                      : 'border-[#1E293B] bg-[#1E293B]/30 hover:bg-[#1E293B]/60',
                  )}
                >
                  <p className="text-[11px] font-black text-white">{label}</p>
                  <p className="text-[9px] font-bold uppercase tracking-wider text-[#64748B]">
                    {dueDate ? formatShortDate(dueDate) : 'Irmão'} ·{' '}
                    <span
                      className={cn(
                        status === 'sent' && 'text-emerald-400',
                        status === 'due' && 'text-amber-400',
                      )}
                    >
                      {status ? STATUS_LABEL[status] : ''}
                    </span>
                  </p>
                </button>
              );
            })}
          </div>

          <textarea
            value={messageText}
            onChange={(e) => {
              setMessageText(e.target.value);
              setCopied(false);
            }}
            rows={9}
            className="mt-4 w-full resize-none rounded-xl border border-[#1E293B]/60 bg-[#0B1220] p-4 text-[12px] font-medium leading-relaxed text-[#E2E8F0] focus:border-[#0EA5E9] focus:outline-none"
          />

          {liveSendTarget && !waContact && (
            <p className="mt-2 flex items-center gap-1.5 text-[10px] font-bold text-amber-400">
              <AlertTriangle className="h-3 w-3" />
              {liveSendTarget?.direction === 'outgoing'
                ? 'Cadastre o WhatsApp do irmão designado para abrir a conversa.'
                : 'Cadastre o contato (WhatsApp) para abrir a conversa.'}
            </p>
          )}

          {liveSendTarget?.direction === 'incoming' && formatTalkTime(weekendTime) === '' && (
            <p className="mt-2 text-[10px] font-bold text-[#64748B]">
              Horário não definido em Parâmetros; o texto saiu sem o horário.
            </p>
          )}

          {liveSendTarget?.direction === 'outgoing' &&
            formatTalkTime(liveSendTarget.entry.time || '') === '' && (
              <p className="mt-2 text-[10px] font-bold text-[#64748B]">
                Horário não cadastrado para este enviado; o texto saiu com “a confirmar”.
              </p>
            )}

          <DialogFooter className="mt-4 gap-2 sm:justify-start">
            {waLink ? (
              <a
                href={waLink}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => {
                  if (!currentSentAt) void markMessage(sendKind, new Date().toISOString());
                }}
                className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 text-sm font-bold text-white transition-colors hover:bg-emerald-700"
              >
                <MessageCircle className="h-4 w-4" />
                Abrir WhatsApp
              </a>
            ) : (
              <span className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-[#1E293B] px-6 text-sm font-bold text-[#64748B]">
                <MessageCircle className="h-4 w-4" />
                Sem WhatsApp
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={handleCopy}
              className="h-11 rounded-xl border-[#1E293B] px-4 text-[#94A3B8]"
              title="Copiar mensagem"
            >
              {copied ? (
                <Check className="h-4 w-4 text-emerald-400" />
              ) : (
                <ClipboardCopy className="h-4 w-4" />
              )}
            </Button>
            {canShare && (
              <Button
                type="button"
                variant="outline"
                onClick={handleShare}
                className="h-11 rounded-xl border-[#1E293B] px-4 text-[#94A3B8]"
                title="Compartilhar mensagem (celular)"
              >
                <Share2 className="h-4 w-4" />
              </Button>
            )}
          </DialogFooter>

          <div className="mt-1 flex flex-wrap items-center gap-2">
            {!currentSentAt && (
              <button
                onClick={() => void markMessage(sendKind, new Date().toISOString())}
                className="inline-flex items-center gap-1.5 text-[10px] font-bold text-[#64748B] transition-colors hover:text-emerald-400"
              >
                <Check className="h-3 w-3" />
                Já enviei, marcar como enviada
              </button>
            )}
            {currentSentAt && (
              <button
                onClick={() => void markMessage(sendKind, '')}
                className="inline-flex items-center gap-1.5 text-[10px] font-bold text-[#64748B] transition-colors hover:text-amber-400"
              >
                <RotateCcw className="h-3 w-3" />
                Desfazer envio
              </button>
            )}
            {currentSentAt && (
              <span className="text-[10px] font-bold text-emerald-400">
                Registrada em {new Date(currentSentAt).toLocaleString('pt-BR')}
              </span>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Dialog: remoção */}
      <Dialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="sm:max-w-md bg-[#0F172A] border-none rounded-[32px] p-6 sm:p-8 shadow-xl shadow-black/30">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black text-white tracking-tight">
              Remover Orador
            </DialogTitle>
            <p className="text-[#94A3B8] font-bold text-sm">
              Remover{' '}
              <span className="text-red-500 font-black">
                {deleteTarget?.entry.speaker || 'este orador'}
              </span>
              {deleteTarget
                ? ` do dia ${formatDate(resolvedDate(deleteTarget.entry))}`
                : ''}{' '}
              d{deleteTarget?.direction === 'incoming' ? 'a tela Fim de semana' : 'a lista de enviados'}?
              O restante da programação da semana é mantido.
            </p>
          </DialogHeader>
          <DialogFooter className="pt-6 gap-3 sm:justify-start">
            <Button
              onClick={handleDelete}
              className="bg-red-600 hover:bg-red-700 text-white font-bold h-11 rounded-xl px-8 flex-1"
            >
              Sim, Remover
            </Button>
            <Button
              variant="outline"
              onClick={() => setDeleteTarget(null)}
              className="border-[#1E293B] text-[#94A3B8] h-11 rounded-xl px-8"
            >
              Cancelar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
