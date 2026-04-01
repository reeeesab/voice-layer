# Voice Layer (Twilio + Deepgram + OpenAI TTS)

This is a **separate voice/call service** so it does not affect the existing web agent.
It maps each Twilio phone number to a venue and uses that venue’s knowledge base via the agent API.

## How It Works

1. **Incoming call → Twilio Voice webhook**
2. Webhook returns TwiML with `<Connect><Stream>` to this service
3. WebSocket receives audio
4. Audio → Deepgram STT → transcript
5. Transcript → Agent API (`/api/chat`) with `channel=twilio` + `sessionId=callSid`
6. Agent text reply → OpenAI TTS
7. TTS audio streamed back to Twilio

## Configure per‑venue numbers

Add each Twilio phone number to `venue_channels`:

```
channel = "twilio"
channel_id = "+14155551234"   // E.164 format
venue_id = <venue UUID>
```

You can add this from the Venue Detail page → Channels.

## Voice DB (separate tables)

Run `db/voice_layer.sql` in Supabase to create:
- `voice_calls`
- `voice_transcripts`

These tables store call metadata + full transcripts + any captured user facts (name/email/phone).

## Environment

Copy `.env.example` → `.env` and fill:

- `PUBLIC_BASE_URL` (public HTTPS base for Twilio to reach this service)
- `AGENT_BASE_URL` (your agent API, e.g. `http://localhost:3000`)
- `SUPABASE_URL`
- `SUPABASE_SERVICE_KEY`
- `DEEPGRAM_API_KEY`
- `OPENAI_API_KEY`

## Twilio Webhook

Point your Twilio number’s **Voice webhook** to:

```
POST https://<PUBLIC_BASE_URL>/voice/inbound
```

Twilio will connect a media stream to:

```
wss://<PUBLIC_BASE_URL>/voice/stream
```

## Run

```
cd voice-layer
npm install
npm run dev
```

## Notes

- Each call gets its **own session** (`sessionId = callSid`) so callers do not share memory.
- The venue is resolved by the **dialed number** (`To`) using `venue_channels`.
# voice-layer
# voice-layer
# voice-layer
