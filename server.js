const express = require('express');
const { CallAutomationClient, callAutomationEventParser } = require('@azure/communication-call-automation');
require('dotenv').config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const connectionString = process.env.ACS_CONNECTION_STRING;
const publicUri = process.env.PUBLIC_URI;

if (!connectionString || connectionString.includes("<your-acs-resource>")) {
  console.warn("Warning: ACS_CONNECTION_STRING is not set or has default placeholder values in .env.");
}

let client;
try {
  if (connectionString && !connectionString.includes("<your-acs-resource>")) {
    client = new CallAutomationClient(connectionString);
  }
} catch (e) {
  console.error("Error initializing CallAutomationClient:", e.message);
}

// In-memory call states to track retry counters
const callStates = new Map();

// Helper to trigger the DTMF recognition prompt
async function triggerIvrPrompt(callMedia, targetParticipant, textPrompt) {
  const playSource = {
    kind: "textSource",
    text: textPrompt,
    voiceName: "en-US-JennyNeural"
  };

  const recognizeOptions = {
    playPrompt: playSource,
    maxTonesToCollect: 1,
    initialSilenceTimeoutInSeconds: 10,
    interruptPrompt: true,
    kind: "callMediaRecognizeDtmfOptions"
  };

  console.log(`Triggering IVR menu: "${textPrompt}"`);
  await callMedia.startRecognizing(targetParticipant, recognizeOptions);
}

/**
 * Event Grid IncomingCall Webhook
 * Set this as the endpoint in your Azure Event Grid Subscription for "Incoming Call" event.
 */
app.post('/api/incomingCall', async (req, res) => {
  try {
    const event = req.body[0];
    if (!event) {
      return res.status(400).send("No event body received.");
    }

    console.log(`Received Event Grid event: ${event.eventType}`);

    // 1. Handle Webhook Validation from Event Grid (mandatory for registration)
    if (event.eventType === "Microsoft.EventGrid.SubscriptionValidationEvent") {
      console.log("Handling Subscription Validation event.");
      return res.status(200).json({
        validationResponse: event.data.validationCode
      });
    }

    // 2. Handle Actual Incoming Call
    if (event.eventType === "Microsoft.Communication.IncomingCall") {
      const incomingCallContext = event.data.incomingCallContext;
      const callbackUri = `${publicUri.replace(/\/$/, '')}/api/callback`;
      
      console.log(`Answering incoming call from ${event.data.from?.rawId || 'unknown'}`);
      console.log(`Callback URI registered: ${callbackUri}`);

      const answerOptions = {};
      // Link Cognitive Services for TTS (highly recommended to set up in .env)
      if (process.env.COGNITIVE_SERVICES_ENDPOINT) {
        answerOptions.callIntelligenceOptions = {
          cognitiveServicesEndpoint: process.env.COGNITIVE_SERVICES_ENDPOINT
        };
      }

      if (!client) {
        throw new Error("CallAutomationClient not initialized. Please fill ACS credentials in your .env file.");
      }

      await client.answerCall(incomingCallContext, callbackUri, answerOptions);
      return res.status(200).send("Answering call...");
    }

    return res.status(200).send("Event type not handled.");
  } catch (error) {
    console.error("Error in /api/incomingCall route:", error);
    return res.status(500).send(error.message);
  }
});

/**
 * Call Automation Mid-Call Webhook
 * Handled internally by ACS.
 */
app.post('/api/callback', async (req, res) => {
  try {
    const events = req.body;
    if (!events || !Array.isArray(events)) {
      return res.status(400).send("Invalid callback payload.");
    }

    for (const rawEvent of events) {
      // Parse raw CloudEvent into typed CallAutomation event
      const event = callAutomationEventParser.parse(rawEvent);
      const eventKind = event.kind || event.type;
      const callConnectionId = event.callConnectionId;
      console.log(`Callback Event Received: ${eventKind} (Connection ID: ${callConnectionId})`);

      if (!client) {
        console.error("CallAutomationClient is not initialized.");
        continue;
      }

      const callConnection = client.getCallConnection(callConnectionId);
      const callMedia = callConnection.getCallMedia();

      // 1. Call Connected -> Trigger the first DTMF prompt
      if (eventKind === "CallConnected") {
        console.log(`Call connection established successfully.`);
        callStates.set(callConnectionId, { retries: 0 });

        // Retrieve properties to find target participants
        const properties = await callConnection.getCallProperties();
        const targetParticipant = properties.targets[0];

        if (!targetParticipant) {
          console.error("No caller participant found in CallProperties.");
          continue;
        }

        await triggerIvrPrompt(callMedia, targetParticipant, "Welcome. Press 1 for English, press 2 for other options.");
      } 
      
      // 2. DTMF Input Collected
      else if (eventKind === "RecognizeCompleted") {
        const tone = event.dtmfResult?.tones?.[0];
        console.log(`DTMF Tone recognized: ${tone}`);

        const properties = await callConnection.getCallProperties();
        const targetParticipant = properties.targets[0];

        if (tone === "one") {
          console.log("Caller selected English.");
          const playSource = {
            kind: "textSource",
            text: "You have selected English. Please hold while we transfer your call to an agent. Goodbye.",
            voiceName: "en-US-JennyNeural"
          };
          await callMedia.playToAll([playSource], { operationContext: "termination" });
        } else if (tone === "two") {
          console.log("Caller selected other options.");
          const playSource = {
            kind: "textSource",
            text: "You have selected other options. Transferring your call now. Goodbye.",
            voiceName: "en-US-JennyNeural"
          };
          await callMedia.playToAll([playSource], { operationContext: "termination" });
        } else {
          // Any other tone pressed
          console.log(`Caller pressed unrecognized tone: ${tone}`);
          let state = callStates.get(callConnectionId) || { retries: 0 };
          state.retries += 1;
          callStates.set(callConnectionId, state);

          if (state.retries < 3 && targetParticipant) {
            await triggerIvrPrompt(callMedia, targetParticipant, "Invalid option. Please press 1 for English, or press 2 for other options.");
          } else {
            console.log("Max retries exceeded. Exiting...");
            const playSource = {
              kind: "textSource",
              text: "Too many invalid attempts. Goodbye.",
              voiceName: "en-US-JennyNeural"
            };
            await callMedia.playToAll([playSource], { operationContext: "termination" });
          }
        }
      } 
      
      // 3. DTMF Recognition Failed (e.g. silence timeout)
      else if (eventKind === "RecognizeFailed") {
        console.log(`Recognition failed: ${event.resultInformation?.message || 'silence timeout'}`);
        
        let state = callStates.get(callConnectionId) || { retries: 0 };
        state.retries += 1;
        callStates.set(callConnectionId, state);

        const properties = await callConnection.getCallProperties();
        const targetParticipant = properties.targets[0];

        if (state.retries < 3 && targetParticipant) {
          console.log(`Retry attempt ${state.retries}. Triggering silence prompt.`);
          await triggerIvrPrompt(callMedia, targetParticipant, "We did not receive any input. Please press 1 for English, or press 2 for other options.");
        } else {
          console.log("Max silent retries exceeded. Terminating call.");
          const playSource = {
            kind: "textSource",
            text: "No input detected. Goodbye.",
            voiceName: "en-US-JennyNeural"
          };
          await callMedia.playToAll([playSource], { operationContext: "termination" });
        }
      } 
      
      // 4. Play Completed -> Hang up call if termination context is present
      else if (eventKind === "PlayCompleted") {
        console.log(`Play operation completed.`);
        if (event.operationContext === "termination") {
          console.log("Hanging up the call (termination context met).");
          await callConnection.hangUp(true);
        }
      } 
      
      // 5. Call Disconnected -> Clean up
      else if (eventKind === "CallDisconnected") {
        console.log(`Call connection disconnected. Cleaning up state map.`);
        callStates.delete(callConnectionId);
      }
    }

    return res.status(200).send();
  } catch (error) {
    console.error("Error in /api/callback route:", error);
    return res.status(500).send(error.message);
  }
});

// Start Server
app.listen(PORT, () => {
  console.log(`\n======================================================`);
  console.log(`MyLiva IVR Backend listening on port: ${PORT}`);
  console.log(`Local IncomingCall endpoint: http://localhost:${PORT}/api/incomingCall`);
  console.log(`Local Callback endpoint: http://localhost:${PORT}/api/callback`);
  console.log(`======================================================\n`);
  console.log(`Steps before running:`);
  console.log(`1. Expose this port using tunnel (e.g. ngrok http ${PORT})`);
  console.log(`2. Update PUBLIC_URI in .env with your HTTPS tunnel URL`);
  console.log(`3. Register the incomingCall webhook URL in Azure Event Grid subscription.`);
  console.log(`======================================================\n`);
});
