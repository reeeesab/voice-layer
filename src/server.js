import 'dotenv/config'
import http from 'http'
import express from 'express'
import { WebSocketServer } from 'ws'
import { createClient } from '@supabase/supabase-js'
import OpenAI from 'openai'
import { createClient as createDeepgram } from '@deepgram/sdk'

const {
  PORT = '4000',
  PUBLIC_BASE_URL = '',
  AGENT_BASE_URL = 'http://localhost:3000',
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
  DEEPGRAM_API_KEY,
  OPENAI_API_KEY,
  OPENAI_TTS_MODEL = 'gpt-4o-mini-tts',
  OPENAI_TTS_VOICE = 'alloy',
} = process.env

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  throw new Error('Missing Supabase env vars')
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
const deepgram = DEEPGRAM_API_KEY ? createDeepgram(DEEPGRAM_API_KEY) : null
const openai = OPENAI_API_KEY ? new OpenAI({ apiKey: OPENAI_API_KEY }) : null

const app = express()
app.use(express.urlencoded({ extended: false }))
app.use(express.json())

app.get('/health', (_req, res) => {
  res.json({ ok: true })
})

app.post('/voice/inbound', async (req, res) => {
  const toNumber = req.body.To
  const fromNumber = req.body.From
  const callSid = req.body.CallSid

  if (!toNumber) {
    res.status(400).send('Missing To number')
    return
  }

  const { data, error } = await supabase
    .from('venue_channels')
    .select('venue_id, venues(name)')
    .eq('channel', 'twilio')
    .eq('channel_id', toNumber)
    .single()

  if (error || !data) {
    res.status(404).send('Unknown venue number')
    return
  }

  if (callSid) {
    await ensureVoiceCall({
      venueId: data.venue_id,
      callSid,
      toNumber,
      fromNumber,
    })
  }

  const wsUrl = `${PUBLIC_BASE_URL.replace(/\/$/, '')}/voice/stream`
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">Thanks for calling ${data.venues?.name || 'our venue'}. This is an AI assistant. Please speak after the tone.</Say>
  <Connect>
    <Stream url="${wsUrl}">
      <Parameter name="venueId" value="${data.venue_id}"/>
      <Parameter name="toNumber" value="${toNumber}"/>
      <Parameter name="fromNumber" value="${fromNumber || ''}"/>
      <Parameter name="callSid" value="${callSid || ''}"/>
    </Stream>
  </Connect>
</Response>`

  res.type('text/xml').send(twiml)
})

const server = http.createServer(app)
const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  if (!req.url?.startsWith('/voice/stream')) {
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, ws => {
    wss.emit('connection', ws)
  })
})

function parseTwilioMessage(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function ensureVoiceCall({ venueId, callSid, toNumber, fromNumber }) {
  const { data } = await supabase
    .from('voice_calls')
    .upsert(
      {
        venue_id: venueId,
        call_sid: callSid,
        to_number: toNumber || null,
        from_number: fromNumber || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'call_sid' }
    )
    .select('id')
    .single()
  return data?.id ?? null
}

async function getVoiceCallBySid(callSid) {
  const { data } = await supabase
    .from('voice_calls')
    .select('id, user_facts')
    .eq('call_sid', callSid)
    .maybeSingle()
  return data ?? null
}

async function appendTranscript({ callId, venueId, role, content }) {
  if (!callId || !content) return
  await supabase.from('voice_transcripts').insert({
    call_id: callId,
    venue_id: venueId,
    role,
    content,
  })
  await supabase
    .from('voice_calls')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', callId)
}

function extractFacts(text) {
  const emailMatch = text.match(/[^\s@]+@[^\s@]+\.[^\s@]+/)
  const phoneMatch = text.match(/(?:\+?\d[\d\s-]{7,})/)
  const nameMatch =
    text.match(/\bmy name is ([a-zA-Z\s]{2,40})/i) ||
    text.match(/\bi am ([a-zA-Z\s]{2,40})/i) ||
    text.match(/\bthis is ([a-zA-Z\s]{2,40})/i)
  const name = nameMatch ? nameMatch[1].trim() : null
  return {
    user_name: name || null,
    user_email: emailMatch ? emailMatch[0].trim() : null,
    user_phone: phoneMatch ? phoneMatch[0].trim() : null,
  }
}

async function updateVoiceFacts({ callId, facts }) {
  if (!callId || !facts) return
  const { data } = await supabase
    .from('voice_calls')
    .select('user_facts')
    .eq('id', callId)
    .maybeSingle()
  const existing = data?.user_facts ?? {}
  const merged = { ...existing, ...facts }
  await supabase
    .from('voice_calls')
    .update({
      user_name: facts.user_name || undefined,
      user_email: facts.user_email || undefined,
      user_phone: facts.user_phone || undefined,
      user_facts: merged,
      updated_at: new Date().toISOString(),
    })
    .eq('id', callId)
}

async function callAgent({ venueId, callSid, toNumber, message }) {
  const payload = {
    channel: 'twilio',
    channelId: toNumber,
    sessionId: callSid,
    messages: [{ role: 'user', content: message }],
  }
  const res = await fetch(`${AGENT_BASE_URL.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(text || 'Agent request failed')
  }
  const reader = res.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let buffer = ''
  let output = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (payload === '[DONE]') break
      let event = null
      try {
        event = JSON.parse(payload)
      } catch {
        event = null
      }
      if (!event?.type) continue
      if (event.type === 'text-delta') {
        output += event.delta ?? ''
      }
    }
  }
  return output.trim()
}

async function textToSpeech(text) {
  if (!openai) return null
  const speech = await openai.audio.speech.create({
    model: OPENAI_TTS_MODEL,
    voice: OPENAI_TTS_VOICE,
    input: text,
    format: 'wav',
  })
  const arrayBuffer = await speech.arrayBuffer()
  return Buffer.from(arrayBuffer)
}

function sendTwilioAudio(ws, streamSid, audioBuffer) {
  if (!audioBuffer) return
  const payload = audioBuffer.toString('base64')
  const message = {
    event: 'media',
    streamSid,
    media: { payload },
  }
  ws.send(JSON.stringify(message))
  ws.send(JSON.stringify({ event: 'mark', streamSid, mark: { name: 'end' } }))
}

wss.on('connection', ws => {
  let streamSid = ''
  let callSid = ''
  let toNumber = ''
  let venueId = ''
  let callId = null
  let dgConnection = null

  ws.on('message', async data => {
    const msg = parseTwilioMessage(data)
    if (!msg) return

    if (msg.event === 'start') {
      streamSid = msg.streamSid
      callSid = msg.start?.callSid ?? ''
      const params = msg.start?.customParameters ?? {}
      venueId = params.venueId || ''
      toNumber = params.toNumber || ''

      if (callSid) {
        const existing = await getVoiceCallBySid(callSid)
        callId = existing?.id ?? null
        if (!callId) {
          callId = await ensureVoiceCall({
            venueId,
            callSid,
            toNumber,
            fromNumber: params.fromNumber || '',
          })
        }
      }

      if (deepgram) {
        dgConnection = deepgram.listen.live({
          model: 'nova-2',
          encoding: 'mulaw',
          sample_rate: 8000,
          channels: 1,
          smart_format: true,
          interim_results: false,
        })

        dgConnection.on('transcript', async event => {
          const transcript = event.channel?.alternatives?.[0]?.transcript
          if (!transcript) return
          await appendTranscript({ callId, venueId, role: 'user', content: transcript })

          const facts = extractFacts(transcript)
          if (facts.user_name || facts.user_email || facts.user_phone) {
            await updateVoiceFacts({ callId, facts })
          }
          const reply = await callAgent({
            venueId,
            callSid,
            toNumber,
            message: transcript,
          })
          if (!reply) return
          await appendTranscript({ callId, venueId, role: 'assistant', content: reply })
          const audio = await textToSpeech(reply)
          if (audio) sendTwilioAudio(ws, streamSid, audio)
        })
      }
      return
    }

    if (msg.event === 'media') {
      if (!dgConnection) return
      const audio = Buffer.from(msg.media.payload, 'base64')
      dgConnection.send(audio)
    }

    if (msg.event === 'stop') {
      if (dgConnection) dgConnection.finish()
      ws.close()
    }
  })
})

server.listen(Number(PORT), () => {
  // eslint-disable-next-line no-console
  console.log(`Voice layer listening on :${PORT}`)
})
