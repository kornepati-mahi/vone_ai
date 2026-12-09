const fs = require('fs');
const https = require('https');
const http = require('http');
const { query, queryOne, insert, update } = require('../config/db');
const { getAIProvider } = require('../providers');
const { SarvamProvider } = require('../providers/voice/sarvam');
const { recordingFilePath } = require('./callRecording');
const { normalizePcm16WavBuffer } = require('./sttAudio');
const realtime = require('./realtime');

const insecureAgent = new https.Agent({ rejectUnauthorized: false });
const reconciledCallIds = new Set();

function parseKeyterms(employee) {
  try {
    if (Array.isArray(employee?.custom_keyterms)) return employee.custom_keyterms;
    if (typeof employee?.custom_keyterms === 'string') return JSON.parse(employee.custom_keyterms);
    if (employee?.livekit_metadata?.custom_keyterms) return employee.livekit_metadata.custom_keyterms;
  } catch {}
  return [];
}

/**
 * Fetch audio bytes from any supported recording reference:
 * - data:audio/... URI
 * - /api/recordings/<file> local WAV/MP3
 * - https://... VoBiz (authenticated with X-Auth-ID / X-Auth-Token), Twilio, or InsForge CDN
 */
async function fetchRecordingAudioBuffer(recordingUrl) {
  if (!recordingUrl || typeof recordingUrl !== 'string') return null;
  const trimmed = recordingUrl.trim();

  if (trimmed.startsWith('data:')) {
    const m = trimmed.match(/^data:([^;]+);base64,(.+)$/s);
    if (!m) return null;
    const mime = m[1].toLowerCase();
    const ext = mime.includes('mp3') || mime.includes('mpeg') ? 'mp3' : 'wav';
    return { buffer: Buffer.from(m[2].trim(), 'base64'), filename: `recording.${ext}`, mimeType: mime };
  }

  if (/^\/api\/recordings\//.test(trimmed)) {
    const fileName = trimmed.split('/').pop();
    const full = recordingFilePath(fileName);
    if (!full || !fs.existsSync(full)) return null;
    const isMp3 = /\.mp3$/i.test(fileName);
    return {
      buffer: fs.readFileSync(full),
      filename: fileName,
      mimeType: isMp3 ? 'audio/mpeg' : 'audio/wav',
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

  const headers = {};
  if (/vobiz\.ai/i.test(parsed.hostname)) {
    if (process.env.VOBIZ_AUTH_ID) headers['X-Auth-ID'] = process.env.VOBIZ_AUTH_ID;
    if (process.env.VOBIZ_AUTH_TOKEN) headers['X-Auth-Token'] = process.env.VOBIZ_AUTH_TOKEN;
  } else if (/twilio\.com/i.test(parsed.hostname)) {
    const sid = process.env.TWILIO_ACCOUNT_SID || '';
    const tok = process.env.TWILIO_AUTH_TOKEN || '';
    if (sid && tok) headers.Authorization = `Basic ${Buffer.from(`${sid}:${tok}`).toString('base64')}`;
  }

  const downloadOnce = (targetUrl, reqHeaders) => new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.get({
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      headers: reqHeaders,
      agent: isHttps ? insecureAgent : undefined,
    }, (res) => {
      if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location) {
        res.resume();
        try {
          return resolve(downloadOnce(new URL(res.headers.location), {}));
        } catch (err) {
          return reject(err);
        }
      }
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error(`Recording download failed (${res.statusCode})`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        const isMp3 = ct.includes('mpeg') || ct.includes('mp3') || /\.mp3(\?|$)/i.test(targetUrl.pathname);
        resolve({
          buffer: buf,
          filename: isMp3 ? 'recording.mp3' : 'recording.wav',
          mimeType: isMp3 ? 'audio/mpeg' : 'audio/wav',
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });

  const downloaded = await downloadOnce(parsed, headers);
  if (!downloaded?.buffer?.length) return null;
  return downloaded;
}

/**
 * Group word-level or utterance-level timestamps into readable customer speech turns.
 */
function entriesToCustomerTurns(sarvamResult) {
  const entries = Array.isArray(sarvamResult?.entries) ? sarvamResult.entries : [];
  if (entries.length > 0) {
    return entries
      .map((e) => ({
        speaker: 'customer',
        text: String(e.transcript || '').trim(),
        ts: Math.max(0, Math.round(Number(e.start_time_seconds || 0))),
      }))
      .filter((t) => t.text.length > 0);
  }
  const tsWords = sarvamResult?.timestamps?.words;
  const tsStarts = sarvamResult?.timestamps?.start_time_seconds;
  if (Array.isArray(tsWords) && tsWords.length > 0 && Array.isArray(tsStarts)) {
    return tsWords
      .map((w, idx) => ({
        speaker: 'customer',
        text: String(w || '').trim(),
        ts: Math.max(0, Math.round(Number(tsStarts[idx] || 0))),
      }))
      .filter((t) => t.text.length > 0);
  }
  if (sarvamResult?.transcript) {
    return [{ speaker: 'customer', text: String(sarvamResult.transcript).trim(), ts: 0 }];
  }
  return [];
}

/**
 * Infer AI vs Customer speakers on a mixed two-speaker diarized transcript
 * using existing AI turns (e.g. greeting match) and chronological turn order.
 */
function mapDiarizedMixedTurns(entries = [], existingAiTurns = [], employeeName = '') {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const speakerTextMap = new Map();
  for (const e of entries) {
    const sid = String(e.speaker_id ?? '0');
    speakerTextMap.set(sid, `${speakerTextMap.get(sid) || ''} ${e.transcript || ''}`.trim());
  }

  let aiSpeakerId = null;
  if (speakerTextMap.size > 1 && existingAiTurns.length > 0) {
    const aiSample = existingAiTurns.map((t) => String(t.text || '').toLowerCase()).join(' ');
    const empNorm = String(employeeName || '').toLowerCase();
    let bestScore = -1;
    for (const [sid, fullText] of speakerTextMap.entries()) {
      const lower = fullText.toLowerCase();
      let score = 0;
      if (empNorm && lower.includes(empNorm)) score += 5;
      if (lower.includes('మాట్లాడుతున్నాను') || lower.includes('నమస్కారం')) score += 3;
      for (const word of aiSample.split(/\s+/).filter((w) => w.length >= 4).slice(0, 20)) {
        if (lower.includes(word)) score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        aiSpeakerId = sid;
      }
    }
  }

  // On outbound calls AI initiates the greeting first
  if (!aiSpeakerId) {
    aiSpeakerId = String(entries[0]?.speaker_id ?? '0');
  }

  return entries
    .map((e) => ({
      speaker: String(e.speaker_id ?? '0') === aiSpeakerId ? 'ai' : 'customer',
      text: String(e.transcript || '').trim(),
      ts: Math.max(0, Math.round(Number(e.start_time_seconds || 0))),
    }))
    .filter((t) => t.text.length > 0);
}

/**
 * Run full post-call reconciliation:
 * 1. Obtain call recording / isolated customer track (normalize WAV for low & loud voices).
 * 2. Use Sarvam AI (`saaras:v4`, mode=codemix) to extract the complete call text.
 * 3. Persist the complete verified transcript in `call_transcripts`.
 * 4. Analyze the full transcript strictly with Groq AI to generate the structured report.
 * 5. Update `calls`, `call_outcomes`, `leads`, `campaign_leads`, and emit `call.analyzed`.
 */
async function reconcileFullCallReport({
  callDbId,
  callId,
  organizationId,
  employee = null,
  customerTrackWav = null,
  mixedWav = null,
  audioBuffer = null,
  audioFilename = 'recording.wav',
  recordingUrl = null,
  duration = 0,
  liveTranscript = null,
  leadId = null,
  campaignId = null,
  employeeId = null,
  status = 'completed',
  force = false,
}) {
  if (!callDbId) return null;

  if (!force && reconciledCallIds.has(callDbId)) {
    return null;
  }

  const callRow = await queryOne('SELECT * FROM calls WHERE id = ?', [callDbId]);
  if (!callRow) return null;

  const orgId = organizationId || callRow.organization_id;
  const effLeadId = leadId ?? callRow.lead_id;
  const effCampaignId = campaignId ?? callRow.campaign_id;
  const effEmployeeId = employeeId ?? callRow.employee_id;
  const effDuration = duration || callRow.duration || 0;
  const effRecordingUrl = recordingUrl || callRow.recording_url || null;

  // Non-connected terminal states (no conversation happened)
  if (status !== 'completed') {
    const terminal = ['failed', 'busy', 'no_answer', 'wrong_number'].includes(status) ? status : 'failed';
    await update('UPDATE calls SET outcome = ? WHERE id = ?', [terminal, callDbId]).catch(() => {});
    await insert(
      'INSERT INTO call_outcomes (call_id, outcome, confidence, reason, next_action) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE outcome=VALUES(outcome)',
      [callDbId, terminal, 1, `Call ${status}.`, null]
    ).catch(() => {});
    if (effLeadId) {
      const leadStatus = terminal === 'busy' ? 'busy' : terminal === 'no_answer' ? 'no_answer' : 'failed';
      await update(
        'UPDATE leads SET status = ?, outcome = ?, last_call_id = COALESCE(last_call_id, ?) WHERE id = ?',
        [leadStatus, terminal, callDbId, effLeadId]
      ).catch(() => {});
    }
    if (effCampaignId && effLeadId) {
      const leadStatus = terminal === 'busy' ? 'busy' : terminal === 'no_answer' ? 'no_answer' : 'failed';
      const res = await update(
        `UPDATE campaign_leads SET status = ?, called_at = COALESCE(called_at, NOW()), last_error = ?
         WHERE campaign_id = ? AND lead_id = ? AND status IN ('calling', 'pending', 'queued')`,
        [leadStatus, status, effCampaignId, effLeadId]
      ).catch(() => null);
      if (res?.changedRows) {
        await update('UPDATE campaigns SET failed_leads = failed_leads + 1 WHERE id = ?', [effCampaignId]).catch(() => {});
      }
    }
    reconciledCallIds.add(callDbId);
    return { outcome: terminal };
  }

  let emp = employee;
  if (!emp && effEmployeeId) {
    emp = await queryOne('SELECT * FROM ai_employees WHERE id = ?', [effEmployeeId]).catch(() => null);
  }

  const dbTranscript = await query(
    'SELECT speaker, text, ts FROM call_transcripts WHERE call_id = ? ORDER BY ts ASC, id ASC',
    [callDbId]
  ).catch(() => []);

  const baseRows = Array.isArray(liveTranscript) && liveTranscript.length >= dbTranscript.length
    ? liveTranscript.filter((t) => t && t.text).map((t) => ({ speaker: t.speaker, text: String(t.text).trim(), ts: Number(t.ts || 0) }))
    : dbTranscript.map((t) => ({ speaker: t.speaker, text: String(t.text).trim(), ts: Number(t.ts || 0) }));

  const keyterms = parseKeyterms(emp);
  const language = emp?.language_code || 'te-IN';
  const sarvam = new SarvamProvider();

  let verifiedRows = baseRows;
  let fullTranscriptText = '';
  let sarvamUsed = false;

  try {
    // Path 1: Isolated normalized customer audio track + known Cartesia AI turns
    if (Buffer.isBuffer(customerTrackWav) && customerTrackWav.length > 44) {
      const sRes = await sarvam.transcribeLongAudio(customerTrackWav, {
        filename: `${callId || 'call'}_customer.wav`,
        language,
        mode: 'codemix',
        keyterms,
        withDiarization: false,
      });

      const sarvamCustomerText = String(sRes?.transcript || '').trim();
      if (sarvamCustomerText) {
        sarvamUsed = true;
        fullTranscriptText = sarvamCustomerText;

        const aiTurns = baseRows.filter((t) => t.speaker === 'ai');
        const liveCustomerTurns = baseRows.filter((t) => t.speaker === 'customer');
        const sarvamCustomerTurns = entriesToCustomerTurns(sRes);

        const liveCustomerLen = liveCustomerTurns.map((t) => t.text).join(' ').length;
        // Prefer timestamped Sarvam turns if multi-segment OR if live VAD missed significant words
        if (sarvamCustomerTurns.length >= 2 || (sarvamCustomerTurns.length === 1 && liveCustomerTurns.length <= 1) || sarvamCustomerText.length > liveCustomerLen * 1.15) {
          verifiedRows = [...aiTurns, ...sarvamCustomerTurns]
            .sort((a, b) => (a.ts || 0) - (b.ts || 0));
        } else {
          verifiedRows = baseRows;
        }
        console.log(`[postCall] Sarvam customer-track STT complete for ${callId}: ${sarvamCustomerText.length} chars (${sarvamCustomerTurns.length} customer turns)`);
      }
    } else {
      // Path 2: Full mixed recording audio (fetched from storage / VoBiz / local disk)
      let recFile = null;
      if (Buffer.isBuffer(audioBuffer) && audioBuffer.length > 0) {
        recFile = { buffer: audioBuffer, filename: audioFilename || 'recording.mp3' };
      } else if (Buffer.isBuffer(mixedWav) && mixedWav.length > 44) {
        const norm = normalizePcm16WavBuffer(mixedWav, 16000);
        recFile = { buffer: norm.wavBuffer || mixedWav, filename: `${callId || 'call'}_mixed.wav` };
      } else if (effRecordingUrl) {
        recFile = await fetchRecordingAudioBuffer(effRecordingUrl).catch((err) => {
          console.warn(`[postCall] Could not fetch recording (${effRecordingUrl}): ${err.message}`);
          return null;
        });
      }

      if (recFile?.buffer?.length > 1000) {
        const sRes = await sarvam.transcribeLongAudio(recFile.buffer, {
          filename: recFile.filename,
          language,
          mode: 'codemix',
          keyterms,
          withDiarization: true,
          numSpeakers: 2,
        });
        const fullTxt = String(sRes?.transcript || '').trim();
        if (fullTxt) {
          sarvamUsed = true;
          fullTranscriptText = fullTxt;
          const aiTurns = baseRows.filter((t) => t.speaker === 'ai');
          const diarized = mapDiarizedMixedTurns(sRes.entries || [], aiTurns, emp?.name);
          if (diarized.length > 0 && (baseRows.length < 2 || fullTxt.length > baseRows.map((r) => r.text).join(' ').length)) {
            verifiedRows = diarized;
          } else if (baseRows.length < 2) {
            verifiedRows = [{ speaker: 'customer', text: fullTxt, ts: 0 }];
          }
          console.log(`[postCall] Sarvam full-recording batch STT complete for ${callId}: ${fullTxt.length} chars`);
        }
      }
    }
  } catch (sttErr) {
    console.warn(`[postCall] Sarvam post-call recording transcription skipped (${sttErr.message}); analyzing available transcript.`);
  }

  // Persist improved transcript back to call_transcripts when Sarvam enriched or recovered turns
  if (verifiedRows.length > 0 && (sarvamUsed || dbTranscript.length === 0)) {
    const dbCharLen = dbTranscript.map((r) => String(r.text || '')).join('').length;
    const newCharLen = verifiedRows.map((r) => String(r.text || '')).join('').length;
    if (dbTranscript.length === 0 || (sarvamUsed && newCharLen > dbCharLen)) {
      try {
        await update('DELETE FROM call_transcripts WHERE call_id = ?', [callDbId]);
        for (const line of verifiedRows) {
          await insert('INSERT INTO call_transcripts (call_id, speaker, text, ts) VALUES (?,?,?,?)', [
            callDbId,
            line.speaker || 'customer',
            line.text,
            Math.max(0, Number(line.ts || 0)),
          ]);
        }
        if (orgId) {
          realtime.emit(orgId, 'call.transcript_finalized', {
            callId: callId || callRow.call_id,
            callDbId,
            turns: verifiedRows.length,
            sarvamVerified: sarvamUsed,
          });
        }
      } catch (dbErr) {
        console.warn(`[postCall] Failed updating call_transcripts for ${callDbId}: ${dbErr.message}`);
      }
    }
  }

  // Fewer than two exchanges AND no customer speech -> fallback verdict without guessing
  const hasCustomerSpeech = verifiedRows.some((r) => r.speaker === 'customer' && r.text && r.text.length >= 2);
  if (verifiedRows.length < 2 && !hasCustomerSpeech) {
    const fallbackOutcome = effDuration >= 15 ? 'follow_up' : 'no_answer';
    const fallbackSummary = effDuration >= 15
      ? `Call connected for ${effDuration}s, but the customer did not leave enough spoken responses.`
      : `Call ended after ${effDuration}s with no customer speech captured.`;
    await update('UPDATE calls SET outcome = ?, summary = COALESCE(summary, ?) WHERE id = ?', [
      fallbackOutcome,
      fallbackSummary,
      callDbId,
    ]).catch(() => {});
    if (effLeadId) {
      await update(
        'UPDATE leads SET status = ?, outcome = ?, last_call_id = COALESCE(last_call_id, ?) WHERE id = ?',
        [effDuration >= 15 ? 'contacted' : 'no_answer', fallbackOutcome, callDbId, effLeadId]
      ).catch(() => {});
    }
    reconciledCallIds.add(callDbId);
    return { outcome: fallbackOutcome, summary: fallbackSummary, transcript: verifiedRows, sarvamUsed };
  }

  // Strictly use Groq API key for full post-call analytics report
  try {
    const ai = getAIProvider('groq');
    const analysis = await ai.analyzeCall(verifiedRows, emp, {
      duration: effDuration,
      recordingUrl: effRecordingUrl,
      fullTranscriptText: fullTranscriptText || verifiedRows.map((r) => `${r.speaker}: ${r.text}`).join('\n'),
    });
    const outcome = analysis.outcome || 'follow_up';

    await update(
      `UPDATE calls SET sentiment=?, intent=?, summary=?, outcome=?, outcome_confidence=?, outcome_reason=?, next_action=? WHERE id=?`,
      [
        analysis.sentiment || null,
        analysis.intent || null,
        analysis.summary || null,
        outcome,
        analysis.outcomeConfidence ?? null,
        analysis.outcomeReason || null,
        analysis.nextAction || null,
        callDbId,
      ]
    );

    await insert(
      `INSERT INTO call_outcomes (call_id, outcome, confidence, reason, next_action)
       VALUES (?,?,?,?,?)
       ON DUPLICATE KEY UPDATE outcome=VALUES(outcome), confidence=VALUES(confidence), reason=VALUES(reason), next_action=VALUES(next_action)`,
      [
        callDbId,
        outcome,
        analysis.outcomeConfidence || 0,
        analysis.outcomeReason || null,
        analysis.nextAction || null,
      ]
    );

    if (effLeadId) {
      const fields = { status: 'contacted', outcome };
      if (outcome === 'interested') fields.status = 'interested';
      if (outcome === 'converted') fields.status = 'converted';
      if (outcome === 'not_interested') fields.status = 'not_interested';
      if (outcome === 'callback') fields.status = 'callback_requested';
      await update(
        'UPDATE leads SET status = ?, outcome = ?, last_call_id = COALESCE(last_call_id, ?), employee_id = COALESCE(employee_id, ?) WHERE id = ?',
        [fields.status, outcome, callDbId, effEmployeeId, effLeadId]
      ).catch(() => {});
    }

    if (effCampaignId && effLeadId) {
      const leadCampStatus = status === 'completed' ? 'contacted' : 'failed';
      await update(
        `UPDATE campaign_leads SET status = ?, called_at = COALESCE(called_at, NOW())
         WHERE campaign_id = ? AND lead_id = ? AND status IN ('calling', 'pending', 'queued')`,
        [leadCampStatus, effCampaignId, effLeadId]
      ).then(async (res) => {
        if (res?.changedRows) {
          await update(
            `UPDATE campaigns SET completed_leads = completed_leads + 1 WHERE id = ?`,
            [effCampaignId]
          ).catch(() => {});
        }
      }).catch(() => {});
    }

    reconciledCallIds.add(callDbId);
    await insert('INSERT INTO call_events (call_id, event_type, payload) VALUES (?,?,?)', [
      callDbId,
      'call.sarvam_groq_report',
      JSON.stringify({ outcome, sentiment: analysis.sentiment, sarvamUsed, turns: verifiedRows.length }),
    ]).catch(() => {});

    if (orgId) {
      realtime.emit(orgId, 'call.analyzed', {
        callId: callId || callRow.call_id,
        callDbId,
        outcome,
        sentiment: analysis.sentiment,
        intent: analysis.intent,
        summary: analysis.summary,
        nextAction: analysis.nextAction,
        sarvamVerified: sarvamUsed,
      });
    }

    console.log(`[postCall] Groq report complete for ${callId || callRow.call_id}: ${outcome} (${analysis.sentiment}) [sarvam=${sarvamUsed}]`);
    return { ...analysis, outcome, transcript: verifiedRows, sarvamUsed };
  } catch (err) {
    console.warn(`[postCall] Groq report failed for ${callId || callRow.call_id}: ${err.message}`);
    return { transcript: verifiedRows, sarvamUsed, error: err.message };
  }
}

module.exports = {
  reconcileFullCallReport,
  fetchRecordingAudioBuffer,
  reconciledCallIds,
};
