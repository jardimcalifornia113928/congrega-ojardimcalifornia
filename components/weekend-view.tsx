'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  Calendar,
  Save,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Wrench,
  Sparkles
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { db } from '@/lib/firebase';
import { useAuth } from '@/components/auth-provider';
import { handleFirestoreError, OperationType } from '@/lib/firebase-utils';
import { mergeSuperintendent } from '@/lib/superintendent';
import { PublisherInput, type PublisherInputProps } from '@/components/ui/publisher-input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  query,
  getDoc,
} from 'firebase/firestore';
import { toast } from 'sonner';
import { MeetingPreviewModal, type MidweekPreviewData, type WeekendPreviewData } from '@/components/meeting-preview-modal';
import { TALK_THEMES } from '@/lib/talk-themes';

// Mapeamento de roles para designações do Fim de Semana
const WEEKEND_ROLE_MAP: Record<string, string> = {
  "Presidente": "Fim de semana::Presidente",
  "Oração inicial": "Fim de semana::Oração inicial",
  "Oração final": "Fim de semana::Oração final",
  "Orador local": "Fim de semana::Orador local",
  "Orador visitante": "Fim de semana::Orador fora",
  "Dirigente A sentinela": "Fim de semana::Dirigente A Sentinela",
  "Leitor A sentinela": "Fim de semana::Leitor",
  "Indicador 01": "Designação Mecânica::Indicador",
  "Indicador 02": "Designação Mecânica::Indicador",
  "Microfone 01": "Designação Mecânica::Microfones",
  "Microfone 02": "Designação Mecânica::Microfones",
  "Palco": "Designação Mecânica::Palco",
  "Audio e Video": "Designação Mecânica::Som",
};

function weekendGetDesignationKey(role: string): string {
  return WEEKEND_ROLE_MAP[role] || "";
}

// Wrapper local que aplica o mapeamento do fim de semana automaticamente
function WeekendPublisherInput(props: PublisherInputProps) {
  return <PublisherInput {...props} getDesignationKey={weekendGetDesignationKey} />;
}

// ==========================================
// MAIN WEEKEND VIEW COMPONENT
// ==========================================
interface WeekendMeetingData {
  openingPrayer: string;
  closingPrayer: string;
  president: string;
  localSpeaker: string;
  visitingSpeaker: string;
  /** Congregação de origem informada no Arranjo de Oradores */
  visitingSpeakerCongregation: string;
  /** Contato (WhatsApp) do orador; editado no Arranjo de Oradores */
  visitingSpeakerContact: string;
  talkTheme: string;
  watchtowerConductor: string;
  watchtowerReader: string;

  // Visita do Superintendente
  superVisitTheme: string;
  superVisitSuperintendent: string;
  showSuperVisit: boolean;

  // Designação Mecanica
  mechanicalIndicador1: string;
  mechanicalIndicador2: string;
  mechanicalMicrofone1: string;
  mechanicalMicrofone2: string;
  mechanicalPalco: string;
  mechanicalAudioVideo: string;
}

const defaultMeetingData: WeekendMeetingData = {
  openingPrayer: "",
  closingPrayer: "",
  president: "",
  localSpeaker: "",
  visitingSpeaker: "",
  visitingSpeakerCongregation: "",
  visitingSpeakerContact: "",
  talkTheme: "",
  watchtowerConductor: "",
  watchtowerReader: "",

  superVisitTheme: "",
  superVisitSuperintendent: "",
  showSuperVisit: false,

  mechanicalIndicador1: "",
  mechanicalIndicador2: "",
  mechanicalMicrofone1: "",
  mechanicalMicrofone2: "",
  mechanicalPalco: "",
  mechanicalAudioVideo: ""
};

export function WeekendView() {
  const { user, isAdmin } = useAuth();
  const [selectedDate, setSelectedDate] = useState<Date>(() => {
    const today = new Date();
    const day = today.getDay();
    const diff = today.getDate() - day + (day === 0 ? -6 : 1);
    return new Date(today.setDate(diff));
  });

  const [publishers, setPublishers] = useState<any[]>([]);
  const publishersBaseRef = useRef<any[]>([]);
  const [superintendentSettings, setSuperintendentSettings] = useState<{ superintendentName?: string; superintendentDesignations?: string[] } | undefined>(undefined);
  const [meetingData, setMeetingData] = useState<WeekendMeetingData>(defaultMeetingData);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [midweekData, setMidweekData] = useState<MidweekPreviewData | null>(null);
  const [savedWeeks, setSavedWeeks] = useState<string[]>([]);
  const [superintendentName, setSuperintendentName] = useState("");
  const [superintendentWife, setSuperintendentWife] = useState("");
  const [visitStartDate, setVisitStartDate] = useState("");
  const [visitEndDate, setVisitEndDate] = useState("");

  const autoSuperVisit = React.useMemo(() => {
    if (!visitStartDate || !visitEndDate) return false;
    const checkDate = new Date(selectedDate);
    checkDate.setHours(0, 0, 0, 0);
    const start = new Date(visitStartDate + 'T00:00:00');
    const end = new Date(visitEndDate + 'T23:59:59');
    return checkDate >= start && checkDate <= end;
  }, [selectedDate, visitStartDate, visitEndDate]);

  const isVisitActive = meetingData.showSuperVisit || autoSuperVisit;

  const getMondayStr = (date: Date): string => {
    const d = new Date(date);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const mondayStr = getMondayStr(selectedDate);

  const formatWeekRange = (monday: Date): string => {
    const months = [
      "janeiro", "fevereiro", "março", "abril", "maio", "junho",
      "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"
    ];
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    const startDay = monday.getDate();
    const endDay = sunday.getDate();
    const monthName = months[monday.getMonth()];

    if (monday.getMonth() !== sunday.getMonth()) {
      const nextMonthName = months[sunday.getMonth()];
      return `${monthName} ${startDay} - ${nextMonthName} ${endDay}`;
    }

    return `${monthName} ${startDay}-${endDay}`;
  };

  const handlePrevWeek = () => {
    const prev = new Date(selectedDate);
    prev.setDate(prev.getDate() - 7);
    setSelectedDate(prev);
  };

  const handleNextWeek = () => {
    const next = new Date(selectedDate);
    next.setDate(next.getDate() + 7);
    setSelectedDate(next);
  };

  useEffect(() => {
    if (!user) return;
    const q = query(
      collection(db, 'publishers')
    );
    const unsubscribe = onSnapshot(q, (snapshot: any) => {
      publishersBaseRef.current = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })).sort((a: any, b: any) => (a.firstName || "").localeCompare(b.firstName || ""));
      setPublishers(mergeSuperintendent(publishersBaseRef.current, superintendentSettings));
    });
    return () => unsubscribe();
  }, [user]);

  useEffect(() => {
    setPublishers(mergeSuperintendent(publishersBaseRef.current, superintendentSettings));
  }, [superintendentSettings]);

  // Load saved weeks list
  useEffect(() => {
    if (!user) return;
    const q = query(collection(db, 'weekend_meetings'));
    const unsubscribe = onSnapshot(q, (snap) => {
      const weeks = snap.docs.map(d => d.id).sort().reverse();
      setSavedWeeks(weeks);
    });
    return () => unsubscribe();
  }, [user]);

  useEffect(() => {
    if (!user) return;
    setIsLoading(true);

    const docRef = doc(db, 'weekend_meetings', mondayStr);
    const unsubscribe = onSnapshot(docRef, (docSnap: any) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        setMeetingData({
          ...defaultMeetingData,
          ...data
        } as WeekendMeetingData);
      } else {
        setMeetingData(defaultMeetingData);
      }
      setIsLoading(false);
    }, (error: unknown) => {
      console.error("Error loading weekend meeting:", error);
      setIsLoading(false);
      handleFirestoreError(error, OperationType.GET, `weekend_meetings/${mondayStr}`);
    });

    return () => unsubscribe();
  }, [user, mondayStr]);

  const handleSave = async () => {
    if (!user) return;
    setIsSaving(true);
    const toastId = toast.loading("Salvando programação...");
    try {
      await setDoc(doc(db, 'weekend_meetings', mondayStr), {
        ...meetingData,
        weekMonday: mondayStr,
        weekFormatted: formatWeekRange(selectedDate),
        updatedAt: new Date().toISOString()
      });
      toast.success("Programação salva!", { id: toastId });
    } catch (error) {
      console.error("Error saving weekend meeting:", error);
      handleFirestoreError(error, OperationType.WRITE, `weekend_meetings/${mondayStr}`);
      toast.error("Erro ao salvar", { id: toastId });
    } finally {
      setIsSaving(false);
    }
  };

  const handlePreview = async () => {
    if (!user) return;
    setIsPreviewLoading(true);
    try {
      const snap = await getDoc(doc(db, 'midweek_meetings', mondayStr));
      const f = (v?: string) => v || '';

      if (snap.exists()) {
        const d = snap.data();
        setMidweekData({
          weekRange: formatWeekRange(selectedDate),
          president: f(d.president),
          openingPrayer: f(d.openingPrayer),
          closingPrayer: f(d.closingPrayer),
          talkSpeaker: f(d.talkSpeaker),
          talkTheme: f(d.talkTheme),
          gemsSpeaker: f(d.gemsSpeaker),
          gemsTheme: f(d.gemsTheme),
          bibleReadingReader: f(d.bibleReadingReader),
          bibleReadingRef: f(d.bibleReadingRef),
          part1Theme: f(d.part1Theme), part1Speaker: f(d.part1Speaker),
          part1Assistant: f(d.part1Assistant), part1SecondHelper: f(d.part1SecondHelper),
          part2Theme: f(d.part2Theme), part2Speaker: f(d.part2Speaker),
          part2Assistant: f(d.part2Assistant), part2SecondHelper: f(d.part2SecondHelper),
          part3Theme: f(d.part3Theme), part3Speaker: f(d.part3Speaker),
          part3Assistant: f(d.part3Assistant), part3SecondHelper: f(d.part3SecondHelper),
          part4Theme: f(d.part4Theme), part4Speaker: f(d.part4Speaker),
          part4Assistant: f(d.part4Assistant), part4SecondHelper: f(d.part4SecondHelper),
          lifePart1Theme: f(d.lifePart1Theme), lifePart1Speaker: f(d.lifePart1Speaker),
          lifePart2Theme: f(d.lifePart2Theme), lifePart2Speaker: f(d.lifePart2Speaker),
          lifePart3Theme: f(d.lifePart3Theme), lifePart3Speaker: f(d.lifePart3Speaker),
          cbsConductor: f(d.cbsConductor), cbsReader: f(d.cbsReader),
          superVisitTheme: f(d.superVisitTheme),
          superVisitSuperintendent: f(d.superVisitSuperintendent),
          showSuperVisit: d.showSuperVisit ?? false,
          superintendentName: f(superintendentName) || f(d.superintendentName),
          superintendentWife: f(superintendentWife) || f(d.superintendentWife),
          mechanicalIndicador1: f(d.mechanicalIndicador1),
          mechanicalIndicador2: f(d.mechanicalIndicador2),
          mechanicalMicrofone1: f(d.mechanicalMicrofone1),
          mechanicalMicrofone2: f(d.mechanicalMicrofone2),
          mechanicalPalco: f(d.mechanicalPalco),
          mechanicalAudioVideo: f(d.mechanicalAudioVideo),
        });
      } else {
        setMidweekData(null);
      }
      setShowPreview(true);
    } catch (error) {
      console.error("Error loading midweek data:", error);
      toast.error("Erro ao carregar dados do meio de semana.");
    } finally {
      setIsPreviewLoading(false);
    }
  };

  // Fetch superintendent name from settings
  useEffect(() => {
    if (!user) return;
    const docRef = doc(db, 'settings', `congregation_${user.uid}`);
    const unsubscribe = onSnapshot(docRef, (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        setSuperintendentName(data.circuitSuperintendent || "");
        setSuperintendentWife(data.circuitSuperintendentWife || "");
        setSuperintendentSettings({
          superintendentName: data.circuitSuperintendent || "",
          superintendentDesignations: data.superintendentDesignations || [],
        });
        setVisitStartDate(data.visitStartDate || "");
        setVisitEndDate(data.visitEndDate || "");
      }
    });
    return () => unsubscribe();
  }, [user]);

  const updateField = (key: keyof WeekendMeetingData, value: any) => {
    setMeetingData(prev => ({
      ...prev,
      [key]: value
    }));
  };

  if (isLoading) {
    return (
      <div className="h-full w-full flex items-center justify-center bg-[#050B14]">
        <Loader2 className="h-8 w-8 animate-spin text-[#0EA5E9]" />
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col min-h-0">
    <div className="flex-1 overflow-auto pr-2 space-y-6">

      {/* Header (Não imprime no papel) */}
      <div className="flex flex-col gap-4 shrink-0 no-print xl:flex-row xl:items-end xl:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-black text-white tracking-tight mb-1">Reunião de Fim de Semana</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 sm:gap-3">
            <Button
              variant="outline"
              size="icon"
              onClick={handlePrevWeek}
              className="h-8 w-8 border-[#1E293B] text-[#94A3B8] hover:text-white rounded-lg"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="text-sm font-bold text-white uppercase bg-[#1E293B]/40 px-3 py-1 rounded-lg">
              {formatWeekRange(selectedDate)}
            </span>
            <Button
              variant="outline"
              size="icon"
              onClick={handleNextWeek}
              className="h-8 w-8 border-[#1E293B] text-[#94A3B8] hover:text-white rounded-lg"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>

            {/* Saved indicator */}
            <span className={`text-[10px] font-bold px-2 py-1 rounded-md ${savedWeeks.includes(mondayStr) ? 'bg-emerald-500/20 text-emerald-400' : 'bg-yellow-500/10 text-yellow-500'}`}>
              {savedWeeks.includes(mondayStr) ? 'Salvo' : 'Não salvo'}
            </span>

            {/* Saved weeks dropdown */}
            {savedWeeks.length > 0 && (
              <Select
                value="__none__"
                onValueChange={(value) => {
                  if (!value || value === '__none__') return;
                  const parts = String(value).split('-');
                  setSelectedDate(
                    new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])),
                  );
                }}
              >
                <SelectTrigger className="h-8 w-[150px] border-[#1E293B]/50 bg-[#1E293B]/40 text-xs font-bold text-white">
                  <SelectValue>Semanas salvas</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {savedWeeks.map((w) => (
                    <SelectItem key={w} value={w}>
                      {w.split('-').reverse().join('/')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-2 sm:gap-3">
          <Button
            onClick={handlePreview}
            disabled={isPreviewLoading}
            variant="outline"
            className="h-10 border-[#0EA5E9]/50 text-[#0EA5E9] hover:bg-[#0EA5E9]/10 font-bold rounded-xl gap-2 px-5 text-xs transition-all"
          >
            {isPreviewLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              </svg>
            )}
            Visualizar
          </Button>
          <Button
            onClick={handleSave}
            disabled={isSaving}
            className="h-10 bg-[#0EA5E9] hover:bg-blue-700 text-white font-bold rounded-xl shadow-lg shadow-blue-600/20 px-6 text-xs gap-2"
          >
            <Save className="h-4 w-4" />
            {isSaving ? "Salvando..." : "Salvar Quadro"}
          </Button>

          {isVisitActive && (
            <div className="flex items-center gap-2 h-10 px-4 bg-amber-600/20 border border-amber-600/40 rounded-xl text-amber-400 text-xs font-bold">
              <Calendar className="h-4 w-4" />
              {meetingData.showSuperVisit ? "Visita Ativada no Meio de Semana" : "Visita Automática"}
            </div>
          )}
        </div>
      </div>

      {/* Header somente para Impressão */}
      <div className="hidden print:block border-b-2 border-black pb-4 mb-6 text-center">
        <h1 className="text-xl font-bold uppercase tracking-wide text-black">Programação da Reunião de Fim de Semana</h1>
        <h2 className="text-md font-bold text-gray-700 mt-1 capitalize">{formatWeekRange(selectedDate)}</h2>
      </div>

      {/* CARD 1: FIM DE SEMANA */}
      <div className="bg-[#0B1220]/70 border border-[#1E293B]/60 rounded-2xl p-5 mb-6 print-card">
        <div className="flex items-center gap-2 mb-4 border-b border-[#1E293B]/40 pb-2">
          <Sparkles className="h-4 w-4 text-emerald-400 no-print" />
          <h3 className="text-xs font-black text-emerald-400 uppercase tracking-wider">Fim de Semana</h3>
        </div>
        <div className="space-y-4">

          {/* Oração inicial + Oração final + Presidente */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Oração inicial</label>
              <WeekendPublisherInput
                value={meetingData.openingPrayer}
                onChange={(val) => updateField("openingPrayer", val)}
                publishers={publishers}
                roleName="Oração inicial"
                placeholder="Oração inicial"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Oração final</label>
              <WeekendPublisherInput
                value={meetingData.closingPrayer}
                onChange={(val) => updateField("closingPrayer", val)}
                publishers={publishers}
                roleName="Oração final"
                placeholder="Oração final"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Presidente</label>
              <WeekendPublisherInput
                value={meetingData.president}
                onChange={(val) => updateField("president", val)}
                publishers={publishers}
                roleName="Presidente"
                placeholder="Presidente"
              />
            </div>
          </div>

          {/* Orador local + Orador visitante + Congregação de origem */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Orador local</label>
              <WeekendPublisherInput
                value={meetingData.localSpeaker}
                onChange={(val) => updateField("localSpeaker", val)}
                publishers={publishers}
                roleName="Orador local"
                placeholder="Orador local"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Orador visitante</label>
              <div className="hidden print:block text-xs font-medium text-black border-b border-gray-300 pb-1 min-h-[18px]">
                {meetingData.visitingSpeaker || "—"}
              </div>
              <input
                type="text"
                value={meetingData.visitingSpeaker}
                onChange={(e) => updateField("visitingSpeaker", e.target.value)}
                placeholder="Nome do orador visitante"
                className="print:hidden w-full bg-[#0F172A] border border-[#1E293B]/50 focus:border-[#0EA5E9] text-white rounded-lg px-3 py-1.5 h-10 text-xs focus:outline-none transition-all"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Congregação de origem</label>
              <input
                type="text"
                value={meetingData.visitingSpeakerCongregation || ""}
                onChange={(e) => updateField("visitingSpeakerCongregation", e.target.value)}
                placeholder="Congregação do orador visitante"
                className="print:hidden w-full bg-[#0F172A] border border-[#1E293B]/50 focus:border-[#0EA5E9] text-white rounded-lg px-3 py-1.5 h-10 text-xs focus:outline-none transition-all"
              />
            </div>
          </div>

          {/* Tema do discurso */}
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Tema do discurso</label>
            <div className="hidden print:block text-xs font-medium text-black border-b border-gray-300 pb-1 min-h-[18px]">
              {meetingData.talkTheme || "—"}
            </div>
            <Select
              value={meetingData.talkTheme || '__none__'}
              onValueChange={(value) =>
                updateField(
                  'talkTheme',
                  !value || value === '__none__' ? '' : String(value),
                )
              }
            >
              <SelectTrigger className="print:hidden h-10 w-full rounded-lg border-[#1E293B]/50 bg-[#0F172A] px-3 text-xs font-medium text-white">
                <SelectValue>
                  {(value) =>
                    !value || value === '__none__' ? 'Selecione um tema...' : String(value)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">Selecione um tema...</SelectItem>
                {meetingData.talkTheme && !TALK_THEMES.includes(meetingData.talkTheme) && (
                  <SelectItem value={meetingData.talkTheme}>
                    {meetingData.talkTheme}
                  </SelectItem>
                )}
                {TALK_THEMES.map((theme) => (
                  <SelectItem key={theme} value={theme}>
                    {theme}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Dirigente A Sentinela + Leitor A Sentinela */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Dirigente A Sentinela</label>
              <WeekendPublisherInput
                value={meetingData.watchtowerConductor}
                onChange={(val) => updateField("watchtowerConductor", val)}
                publishers={publishers}
                roleName="Dirigente A sentinela"
                placeholder="Dirigente"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Leitor A Sentinela</label>
              <WeekendPublisherInput
                value={meetingData.watchtowerReader}
                onChange={(val) => updateField("watchtowerReader", val)}
                publishers={publishers}
                roleName="Leitor A sentinela"
                placeholder="Leitor"
              />
            </div>
          </div>

          {/* Visita do Superintendente - Tema e Orador (abaixo de Sentinela/Leitor) */}
          {isVisitActive && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Tema da Visita</label>
                <input
                  type="text"
                  maxLength={65}
                  value={meetingData.superVisitTheme}
                  onChange={(e) => updateField("superVisitTheme", e.target.value)}
                  placeholder="Tema da visita (máx. 65 caracteres)"
                  className="w-full bg-[#0F172A] border border-[#1E293B]/50 focus:border-[#0EA5E9] text-white rounded-lg px-3 py-1.5 h-10 text-xs focus:outline-none transition-all"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Orador (Super. Circuito)</label>
                <Select
                  value={meetingData.superVisitSuperintendent || '__none__'}
                  onValueChange={(value) =>
                    updateField(
                      'superVisitSuperintendent',
                      !value || value === '__none__' ? '' : String(value),
                    )
                  }
                >
                  <SelectTrigger className="h-10 w-full rounded-lg border-[#1E293B]/50 bg-[#0F172A] px-3 text-xs font-medium text-white">
                    <SelectValue>
                      {(value) =>
                        !value || value === '__none__' ? 'Selecionar...' : String(value)
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">Selecionar...</SelectItem>
                    {superintendentName && (
                      <SelectItem value={superintendentName}>
                        {superintendentName}
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}

        </div>
      </div>

      {/* CARD 2: DESIGNAÇÃO MECANICA */}
      <div className="bg-[#0B1220]/70 border border-[#1E293B]/60 rounded-2xl p-5 mb-6 print-card">
        <div className="flex items-center gap-2 mb-4 border-b border-[#1E293B]/40 pb-2">
          <Wrench className="h-4 w-4 text-purple-400 no-print" />
          <h3 className="text-xs font-black text-purple-400 uppercase tracking-wider">Designação Mecanica</h3>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Indicador 01</label>
            <WeekendPublisherInput
              value={meetingData.mechanicalIndicador1}
              onChange={(val) => updateField("mechanicalIndicador1", val)}
              publishers={publishers}
              roleName="Indicador 01"
              placeholder="Indicador 01"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Indicador 02</label>
            <WeekendPublisherInput
              value={meetingData.mechanicalIndicador2}
              onChange={(val) => updateField("mechanicalIndicador2", val)}
              publishers={publishers}
              roleName="Indicador 02"
              placeholder="Indicador 02"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Microfone 01</label>
            <WeekendPublisherInput
              value={meetingData.mechanicalMicrofone1}
              onChange={(val) => updateField("mechanicalMicrofone1", val)}
              publishers={publishers}
              roleName="Microfone 01"
              placeholder="Microfone 01"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Microfone 02</label>
            <WeekendPublisherInput
              value={meetingData.mechanicalMicrofone2}
              onChange={(val) => updateField("mechanicalMicrofone2", val)}
              publishers={publishers}
              roleName="Microfone 02"
              placeholder="Microfone 02"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Palco</label>
            <WeekendPublisherInput
              value={meetingData.mechanicalPalco}
              onChange={(val) => updateField("mechanicalPalco", val)}
              publishers={publishers}
              roleName="Palco"
              placeholder="Palco"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider block mb-1">Audio e Video</label>
            <WeekendPublisherInput
              value={meetingData.mechanicalAudioVideo}
              onChange={(val) => updateField("mechanicalAudioVideo", val)}
              publishers={publishers}
              roleName="Audio e Video"
              placeholder="Audio e Video"
            />
          </div>
        </div>
      </div>

      {/* Modal de Pré-visualização */}
      {showPreview && (
        <MeetingPreviewModal
          midweek={midweekData ?? {
            weekRange: formatWeekRange(selectedDate),
            president: '', openingPrayer: '', closingPrayer: '',
            talkSpeaker: '', talkTheme: '', gemsSpeaker: '', gemsTheme: '',
            bibleReadingReader: '', bibleReadingRef: '',
            part1Theme: '', part1Speaker: '', part1Assistant: '', part1SecondHelper: '',
            part2Theme: '', part2Speaker: '', part2Assistant: '', part2SecondHelper: '',
            part3Theme: '', part3Speaker: '', part3Assistant: '', part3SecondHelper: '',
            part4Theme: '', part4Speaker: '', part4Assistant: '', part4SecondHelper: '',
            lifePart1Theme: '', lifePart1Speaker: '',
            lifePart2Theme: '', lifePart2Speaker: '',
            lifePart3Theme: '', lifePart3Speaker: '',
            cbsConductor: '', cbsReader: '',
            superVisitTheme: '', superVisitSuperintendent: '', showSuperVisit: false,
            superintendentName: superintendentName, superintendentWife: superintendentWife,
            mechanicalIndicador1: '', mechanicalIndicador2: '',
            mechanicalMicrofone1: '', mechanicalMicrofone2: '',
            mechanicalPalco: '', mechanicalAudioVideo: '',
          }}
          weekend={{
            president: meetingData.president,
            openingPrayer: meetingData.openingPrayer,
            closingPrayer: meetingData.closingPrayer,
            localSpeaker: meetingData.localSpeaker,
            visitingSpeaker: meetingData.visitingSpeaker,
            talkTheme: meetingData.talkTheme,
            watchtowerConductor: meetingData.watchtowerConductor,
            watchtowerReader: meetingData.watchtowerReader,
            mechanicalIndicador1: meetingData.mechanicalIndicador1,
            mechanicalIndicador2: meetingData.mechanicalIndicador2,
            mechanicalMicrofone1: meetingData.mechanicalMicrofone1,
            mechanicalMicrofone2: meetingData.mechanicalMicrofone2,
            mechanicalPalco: meetingData.mechanicalPalco,
            mechanicalAudioVideo: meetingData.mechanicalAudioVideo,
            showSuperVisit: meetingData.showSuperVisit,
            superVisitTheme: meetingData.superVisitTheme,
            superVisitSuperintendent: meetingData.superVisitSuperintendent,
          }}
          onClose={() => setShowPreview(false)}
          userEmail={user?.email || ''}
        />
      )}
    </div>
    </div>
  );
}
