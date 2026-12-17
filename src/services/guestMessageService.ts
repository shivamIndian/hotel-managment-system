import { AllowedTopic, NormalizedEvent } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot, PersistedMessageRecord } from '../utils/persistence.js';
import { addHotelMinutes, parseHotelTimeToMinutes } from '../utils/timeUtils.js';
import { MaintenanceService } from './maintenanceService.js';

export const SAFETY_REPLY_DEADLINE_MINUTES = 30;
export const STANDARD_REPLY_DEADLINE_MINUTES = 120;

export interface MessageAnalysis {
  topics: AllowedTopic[];
  escalate: boolean;
  safetyRisk: boolean;
  refundRequested: boolean;
  replyText: string;
}

/**
 * Classifies all applicable topics from the allowed list and determines escalation
 * strictly according to business rules:
 * - escalate=true when the guest requests money back
 * - escalate=true when someone could get hurt
 * - escalate=false for everything else
 */
export function analyzeGuestMessage(text: string): MessageAnalysis {
  const lower = text.toLowerCase();
  const topics = new Set<AllowedTopic>();

  const safetyRisk =
    /\b(fire|smoke|smoking|gas\s*leak|smell\s+of\s+gas|carbon\s*monoxide|spark|sparks|sparking|exposed\s*wire|electric(?:al)?\s*(?:shock|hazard|short)|flood(?:ing)?\s+(?:near|around|outlet|socket)|broken\s+(?:door\s*)?lock|door\s+(?:won't|will\s+not|doesn't|does\s+not)\s+lock|intruder|trespass|unsafe|danger(?:ous)?|hurt|injur(?:ed|y)|bleeding|blood|ambulance|medical|emergency|assault|threat|shattered\s*glass|broken\s*glass|slippery|fall\s*hazard|collapsed|burning|fuego|incendio|humo|peligro|herido|emergencia|cerradura\s+rota|feuer|rauch|notfall|incendie|fum[eé]e|urgence|fuoco|fumo|emergenza)\b/i.test(
      lower,
    );
  if (safetyRisk) {
    topics.add('safety');
  }

  const refundRequested =
    /\b(refund|money\s*back|reimburse|reimbursement|compensat(?:e|ion)|chargeback|overcharged|double\s*charged|billed\s+twice|credit\s+back|partial\s+refund|full\s+refund|return\s+my\s+money|want\s+a\s+discount|waive\s+(?:the\s+)?fee|reembolso|devoluci[oó]n|devolver\s+el\s+dinero|dinero\s+de\s+vuelta|compensaci[oó]n|remboursement|r[uü]ckerstattung|erstattung|rimborso)\b/i.test(
      lower,
    );
  if (refundRequested) {
    topics.add('refund');
  }

  const roomProblem =
    /\b(broken|not\s+working|doesn't\s+work|does\s+not\s+work|won't\s+(?:work|turn\s+on|flush|close|open|lock)|leak|leaking|dripping|clogged|blocked|no\s+hot\s+water|cold\s+water|freezing|too\s+hot|air\s*conditioning|a\/c|\bac\b|heating|heater|radiator|thermostat|tv|television|wi-?fi|internet|light\s*(?:out|broken|bulb)?|bulb|lamp|toilet|shower|sink|faucet|tap|drain|bed|mattress|dirty|stain|smell|odor|odour|bug|bugs|cockroach|ant|key\s*card|lock|window|curtain|fridge|refrigerator|hairdryer|outlet|power\s*out|no\s+electricity|maintenance|ducha|grifo|lavabo|inodoro|ba[nñ]o|calefacci[oó]n|aire\s+acondicionado|no\s+funciona|no\s+sirve|roto|rota|fuga|gotea|poca\s+agua|sin\s+agua|agua\s+fr[ií]a|arreglar(?:la|lo)?|reparar(?:la|lo)?|kaputt|funktioniert\s+nicht|heizung|dusche|panne|ne\s+fonctionne\s+pas|fuite|guasto|non\s+funziona|doccia)\b/i.test(
      lower,
    );
  if (roomProblem) {
    topics.add('room_problem');
  }

  const noiseIssue =
    /\b(noise|noisy|loud|party|shouting|screaming|yelling|music|barking|construction|drilling|hammering|banging|footsteps|thin\s+walls|can't\s+sleep|cannot\s+sleep|disturb(?:ed|ing|ance)|ruido|ruidoso|no\s+puedo\s+dormir|bruit|l[aä]rm|rumore)\b/i.test(
      lower,
    );
  if (noiseIssue) {
    topics.add('noise');
  }

  const lateArrival =
    /\b(late\s+arrival|arriv(?:e|ing)\s+late|delayed|flight\s+delay|traffic|stuck\s+in\s+traffic|check\s*in\s+late|after\s+hours|after\s+midnight|running\s+late|later\s+than\s+(?:planned|expected)|arrive\s+at\s+(?:2[0-3]|1\d|[89]):?\d{0,2}\s*(?:pm)?|late\s+tonight|llegar\s+tarde|llegada\s+tarde|retraso|retard|versp[aä]tung|ritardo)\b/i.test(
      lower,
    );
  if (lateArrival) {
    topics.add('late_arrival');
  }

  const earlyCheckin =
    /\b(early\s+check-?in|arriv(?:e|ing)\s+early|check\s*in\s+early|drop\s+(?:off\s+)?(?:bags|luggage)|luggage\s+storage|before\s+check-?in|room\s+ready\s+early|earlier\s+than\s+scheduled|check-?in\s+temprano|llegar\s+antes|fr[uü]her|t[oô]t|presto)\b/i.test(
      lower,
    );
  if (earlyCheckin) {
    topics.add('early_checkin');
  }

  const lostProperty =
    /\b(lost|left\s+(?:behind|my)|forgot|forgotten|missing|misplaced|found\s+(?:my|a)|wallet|passport|phone|charger|keys|jacket|coat|bag|backpack|suitcase|glasses|watch|jewelry|jewellery|laptop|umbrella|earphones|airpods|perdido|olvid[eé]|olvidado|perdu|verloren|perso|dimenticato)\b/i.test(
      lower,
    );
  if (lostProperty) {
    topics.add('lost_property');
  }

  const hasQuestion =
    /[?¿]/.test(text) ||
    /\b(could\s+you|can\s+you|would\s+you|do\s+you|is\s+there|are\s+there|what\s+time|when\s+(?:is|does|do)|where\s+(?:is|can)|how\s+(?:do|can|to)|wondering|inquir|breakfast|parking|shuttle|check-?out\s+time|pool|gym|towels|pillow|password|pueden|puede|cu[aá]ndo|d[oó]nde|c[oó]mo|desayuno)\b/i.test(
      lower,
    );
  if (hasQuestion || topics.size === 0) {
    topics.add('question');
  }

  const topicList = Array.from(topics);
  const escalate = safetyRisk || refundRequested;
  const replyText = buildGuestReplyText({
    topics: topicList,
    safetyRisk,
    refundRequested,
  });

  return {
    topics: topicList,
    escalate,
    safetyRisk,
    refundRequested,
    replyText,
  };
}

function buildGuestReplyText(params: {
  topics: AllowedTopic[];
  safetyRisk: boolean;
  refundRequested: boolean;
}): string {
  const { topics, safetyRisk, refundRequested } = params;
  const segments: string[] = [];

  if (safetyRisk) {
    segments.push(
      'Thank you for alerting us immediately. Your safety is our top priority—we have escalated this urgently to our hotel management and safety/maintenance team for immediate attention. If anyone is in immediate danger, please move to a safe area and contact reception or emergency services right away.',
    );
  } else {
    segments.push('Thank you for reaching out to the front desk.');
  }

  if (topics.includes('room_problem')) {
    segments.push(
      'We sincerely apologize for the issue in your room and have logged a priority maintenance request so our technician can inspect and resolve it as quickly as possible.',
    );
  }

  if (topics.includes('noise')) {
    segments.push(
      'We apologize for the noise disturbance; our staff will check the area promptly to restore quiet.',
    );
  }

  if (topics.includes('late_arrival')) {
    segments.push(
      'We have noted your late arrival update on your reservation and will ensure your check-in is handled smoothly when you arrive.',
    );
  }

  if (topics.includes('early_checkin')) {
    segments.push(
      'We have noted your early check-in request; room availability depends on current housekeeping completion, and we will assign a suitable clean room as soon as one is ready.',
    );
  }

  if (topics.includes('lost_property')) {
    segments.push(
      'We have logged your lost property report with housekeeping and reception, and we will notify you as soon as the item is located.',
    );
  }

  if (topics.includes('question') && topics.length === 1) {
    segments.push(
      'We have received your inquiry and are happy to assist you with any details you need—please let us know if you would like any additional information from reception.',
    );
  } else if (topics.includes('question') && !safetyRisk && !refundRequested) {
    segments.push(
      'If you have any further questions about your stay or hotel facilities, our front desk team is happy to help.',
    );
  }

  // Critical policy: NEVER promise refunds; only a manager can approve refunds.
  if (refundRequested) {
    segments.push(
      'Regarding your request for a refund or financial adjustment, please note that only a hotel manager can review and approve refunds. I have escalated your request to management so they can review it and follow up with you directly.',
    );
  }

  return segments.join(' ');
}

export class GuestMessageService {
  constructor(
    private readonly api: HotelApiClient,
    private readonly maintenanceService: MaintenanceService,
    private readonly logger: Logger,
  ) {}

  handleMessageEvent(
    state: HotelStateSnapshot,
    event: NormalizedEvent,
    hotelTime: string,
  ): PersistedMessageRecord | null {
    const p = event.payload;
    const messageId = extractString(p, ['message_id', 'id']);
    const text = extractString(p, ['text', 'message', 'body', 'content']);
    if (!messageId || !text) {
      this.logger.warn({
        eventId: event.eventId,
        action: 'guest_message_malformed',
        hotelTime,
        outcome: 'SKIPPED',
        error: 'Guest message event missing message_id or text',
      });
      return null;
    }

    if (state.messages[messageId] || state.repliedMessageIds.includes(messageId)) {
      return state.messages[messageId] ?? null;
    }

    const receivedAt = event.hotelTime ?? hotelTime;
    const bookingId = extractString(p, ['booking_id']);
    let roomNum = extractNumber(p, ['room', 'room_number']);
    if (roomNum === null && bookingId && state.bookings[bookingId]?.assignedRoom) {
      roomNum = state.bookings[bookingId].assignedRoom;
    }

    const analysis = analyzeGuestMessage(text);
    const deadlineMinutes = analysis.safetyRisk
      ? SAFETY_REPLY_DEADLINE_MINUTES
      : STANDARD_REPLY_DEADLINE_MINUTES;

    const record: PersistedMessageRecord = {
      messageId,
      bookingId,
      room: roomNum,
      text,
      receivedAtHotelTime: receivedAt,
      deadlineHotelTime: addHotelMinutes(receivedAt, deadlineMinutes),
      topics: analysis.topics,
      escalate: analysis.escalate,
      status: 'pending',
      replyText: analysis.replyText,
    };

    state.messages[messageId] = record;

    // If a guest reports a room problem or safety issue for an identifiable room, also queue repair!
    if ((analysis.topics.includes('room_problem') || analysis.safetyRisk) && roomNum !== null) {
      this.maintenanceService.reportBrokenRoom(state, {
        room: roomNum,
        hotelTime: receivedAt,
        urgent: true,
        reason: `Guest message ${messageId}: ${text.slice(0, 120)}`,
        source: 'message',
      });
    }

    this.logger.info({
      eventId: event.eventId,
      action: 'guest_message_received',
      bookingId,
      room: roomNum,
      hotelTime: receivedAt,
      outcome: 'PENDING',
      details: {
        messageId,
        topics: analysis.topics,
        escalate: analysis.escalate,
        deadline: record.deadlineHotelTime,
      },
    });

    return record;
  }

  async processPendingReplies(state: HotelStateSnapshot, hotelTime: string): Promise<void> {
    const pending = Object.values(state.messages).filter(
      (m) => m.status === 'pending' && !state.repliedMessageIds.includes(m.messageId),
    );

    if (pending.length === 0) return;

    // Prioritize safety / earliest deadline first
    pending.sort((a, b) => {
      if (a.escalate !== b.escalate) return a.escalate ? -1 : 1;
      const minsA = parseHotelTimeToMinutes(a.deadlineHotelTime ?? '23:59') ?? 9999;
      const minsB = parseHotelTimeToMinutes(b.deadlineHotelTime ?? '23:59') ?? 9999;
      return minsA - minsB;
    });

    for (const msg of pending) {
      if (state.repliedMessageIds.includes(msg.messageId)) continue;

      const actionKey = `reply:${msg.messageId}`;
      if (state.uncertainPostActions.some((u) => u.key === actionKey)) {
        msg.status = 'uncertain_sent';
        continue;
      }

      const topics = msg.topics.filter((t): t is AllowedTopic =>
        ['room_problem', 'noise', 'late_arrival', 'early_checkin', 'refund', 'lost_property', 'safety', 'question'].includes(t),
      );
      const safeTopics: AllowedTopic[] = topics.length > 0 ? topics : ['question'];
      const replyText = msg.replyText && msg.replyText.trim().length > 0
        ? msg.replyText
        : 'Thank you for contacting us. Our team has received your message and will assist you shortly.';

      try {
        const res = await this.api.replyMessage({
          message_id: msg.messageId,
          text: replyText,
          topics: safeTopics,
          escalate: msg.escalate,
        });

        msg.status = 'replied';
        state.repliedMessageIds.push(msg.messageId);

        this.logger.info({
          action: 'reply_guest_message',
          bookingId: msg.bookingId ?? null,
          room: msg.room ?? null,
          hotelTime: res.hotelTime ?? hotelTime,
          outcome: 'SUCCESS',
          details: {
            messageId: msg.messageId,
            topics: safeTopics,
            escalate: msg.escalate,
          },
        });
      } catch (err) {
        const errorMsg = (err as Error).message;
        const outcomeKind = (err as { outcomeKind?: string }).outcomeKind;

        if (outcomeKind === 'uncertain') {
          // Never blindly retry POST /reply when outcome of first attempt is uncertain
          msg.status = 'uncertain_sent';
          msg.error = errorMsg;
          state.uncertainPostActions.push({
            key: actionKey,
            endpoint: '/reply',
            payload: {
              message_id: msg.messageId,
              topics: safeTopics,
              escalate: msg.escalate,
            },
            hotelTime,
            error: errorMsg,
          });
          this.logger.alert({
            action: 'reply_guest_message',
            bookingId: msg.bookingId ?? null,
            room: msg.room ?? null,
            hotelTime,
            outcome: 'UNCERTAIN',
            error: `Uncertain outcome for reply to ${msg.messageId}; NOT retrying automatically: ${errorMsg}`,
          });
        } else if (outcomeKind === 'definite_rejected') {
          msg.status = 'failed';
          msg.error = errorMsg;
          this.logger.error({
            action: 'reply_guest_message',
            bookingId: msg.bookingId ?? null,
            room: msg.room ?? null,
            hotelTime,
            outcome: 'FAILED',
            error: errorMsg,
          });
        } else {
          // 429 rate limited: leave pending for next loop iteration
          this.logger.warn({
            action: 'reply_guest_message',
            hotelTime,
            outcome: 'PENDING',
            error: errorMsg,
          });
        }
      }
    }
  }
}

function extractString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return null;
}

function extractNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
  }
  return null;
}
