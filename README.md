# MyLiva Voice IVR - Azure Call Automation Backend

This repository contains a Node.js Express server that integrates with **Azure Communication Services (ACS) Call Automation** to provide an Interactive Voice Response (IVR) phone system.

When users call your Azure phone number, they are presented with a voice menu ("Press 1 for English, press 2 for other options") and their keypad inputs (DTMF tones) are processed to route the call or play custom announcements.

---

## Architecture Overview

```mermaid
sequenceDiagram
    autonumber
    actor Caller as PSTN Caller (Phone)
    participant Azure as Azure Communication Services
    participant Server as Node.js IVR Server (Local)

    Caller->>Azure: Dial ACS Phone Number
    Azure->>Server: HTTP POST /api/incomingCall (Event Grid Webhook)
    Note over Server: CallAutomationClient.answerCall(...)
    Server->>Azure: Respond 200 OK (Answering Call)
    Azure-->>Caller: [Call Connected & Established]
    Azure->>Server: HTTP POST /api/callback [CallConnected]
    Note over Server: startRecognizing(DTMF Option)
    Azure-->>Caller: Text-to-Speech prompt plays
    Caller->>Azure: Press key (e.g. 1)
    Azure->>Server: HTTP POST /api/callback [RecognizeCompleted]
    Note over Server: Play confirmation & set context "termination"
    Azure-->>Caller: "You have selected English..."
    Azure->>Server: HTTP POST /api/callback [PlayCompleted]
    Note over Server: callConnection.hangUp(true)
    Azure-->>Caller: [Call Hangs Up / Terminated]
```

---

## 🛠️ Step-by-Step Setup Guide

### 1. Link Azure AI/Cognitive Services
To play dynamic spoken voice responses (Text-to-Speech), you must link a Cognitive Service resource to your ACS resource:
1. Open the **Azure Portal**.
2. Go to your **Azure Communication Services** resource.
3. In the left navigation, under *Settings*, click **Cognitive Services**.
4. Click **Link Cognitive Service** and select/create a resource in the same region.
5. In the linked Cognitive Service, ensure the ACS Identity is assigned the role **"Cognitive Services User"**.
6. Copy the **Endpoint URL** of your Cognitive Service.

### 2. Configure Local Environment
Install dependencies:
```bash
npm install
```

Create a `.env` file in the root directory (or update the existing one):
```env
PORT=3000
ACS_CONNECTION_STRING="endpoint=https://<your-acs-resource>.communication.azure.com/;accesskey=<your-key>"
COGNITIVE_SERVICES_ENDPOINT="https://<your-cognitive-resource>.cognitiveservices.azure.com/"
PUBLIC_URI="https://<your-subdomain>.ngrok-free.app"
```

### 3. Expose Your Local Server to Azure
Azure services communicate asynchronously with your application via webhooks. To run and debug locally:
1. Use a tunneling tool like **ngrok**:
   ```bash
   ngrok http 3000
   ```
2. Copy the resulting public HTTPS URL (e.g., `https://abcd-1234.ngrok-free.app`).
3. Set this URL as the `PUBLIC_URI` value in your `.env` file.

### 4. Create Event Grid Subscription
To route incoming calls to your local server:
1. Navigate to your **Azure Communication Services** resource in the Azure Portal.
2. Click **Events** in the left menu, then click **+ Event Subscription**.
3. Fill in the following details:
   - **Name:** `ivr-incoming-call-sub`
   - **Event Schema:** `Event Grid Schema`
   - **System Topic Name:** (Create one or select existing)
   - **Filter to Event Types:** Select **only** `Incoming Call`.
   - **Endpoint Type:** `Web Hook`
   - **Endpoint URL:** `https://<your-subdomain>.ngrok-free.app/api/incomingCall` (your `PUBLIC_URI` + `/api/incomingCall`)
4. Click **Create**. Event Grid will automatically send a subscription validation ping to your server and register successfully!

---

## 🚀 Running the Server

Start the server in development mode:
```bash
npm run dev
```

Start the server in production mode:
```bash
npm start
```

### Test Call Flow
1. Dial your Azure phone number.
2. The server will answer the call.
3. You will hear: *"Welcome. Press 1 for English, press 2 for other options."*
4. Press `1` or `2` on your keypad.
5. You will hear the corresponding confirmation text-to-speech, and then the call will hang up.
