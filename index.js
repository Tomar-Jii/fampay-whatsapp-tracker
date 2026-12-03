const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const express = require('express');
const mongoose = require('mongoose');
const pino = require('pino');
const {
  default: makeWASocket,
  fetchLatestBaileysVersion,
  BufferJSON,
  initAuthCreds,
  proto,
  DisconnectReason
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json());

// Environment Variables (Render dashboard me set karne hain)
const MONGO_URI = process.env.MONGO_URI?.trim();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim();
const BOT_NUMBER = (process.env.BOT_NUMBER || '').replace(/[^0-9]/g, '');
const PARENTS_NUMBERS = (process.env.PARENTS_NUMBERS || '')
  .split(',')
  .map((num) => num.replace(/[^0-9]/g, ''))
  .filter(Boolean);

// Schemas
const WalletSchema = new mongoose.Schema({
  id: { type: String, default: 'main_wallet' },
  balance: { type: Number, default: 5000 }, // Apna starting FamPay balance yahan set karo
  totalInvested: { type: Number, default: 0 }
});
const Wallet = mongoose.model('Wallet', WalletSchema);

const AuthSchema = new mongoose.Schema({
  _id: String,
  data: String
});
const AuthModel = mongoose.model('Auth', AuthSchema);

// MongoDB Auth Adapter (Taaki Render restart par WhatsApp logout na ho)
async function useMongoAuth() {
  const writeData = async (data, id) => {
    const str = JSON.stringify(data, BufferJSON.replacer);
    await AuthModel.findByIdAndUpdate(id, { data: str }, { upsert: true });
  };
  const readData = async (id) => {
    const doc = await AuthModel.findById(id);
    return doc ? JSON.parse(doc.data, BufferJSON.reviver) : null;
  };
  const removeData = async (id) => {
    await AuthModel.findByIdAndDelete(id);
  };

  const creds = (await readData('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            let value = await readData(`${type}-${id}`);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) await writeData(value, key);
              else await removeData(key);
            }
          }
        }
      }
    },
    saveCreds: () => writeData(creds, 'creds')
  };
}

let sock;
let isWhatsAppReady = false;

async function startWhatsApp() {
  const { state, saveCreds } = await useMongoAuth();
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04']
  });

  // Pairing Code generate karna (sirf pehli baar)
  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(BOT_NUMBER);
        console.log('====================================');
        console.log('WHATSAPP PAIRING CODE:', code);
        console.log('====================================');
      } catch (err) {
        console.error('Pairing code error:', err);
      }
    }, 4000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      isWhatsAppReady = false;
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) startWhatsApp();
    } else if (connection === 'open') {
      isWhatsAppReady = true;
      console.log('WhatsApp Connected Successfully!');
    }
  });
}

// Gemini API se FamPay notification parse karna
async function parseNotification(title, text) {
  const prompt = `Analyze this FamPay notification. Return ONLY raw JSON without markdown.
  Notification: "${title} - ${text}"
  Format: {"isPayment": boolean, "type": "debit" | "credit", "amount": number, "merchant": "string", "isInvestment": boolean}
  Rule: Set isInvestment true if merchant is Groww, Zerodha, Coin, INDmoney, SIP, Mutual Fund, or Stocks.`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    }
  );
  const data = await res.json();
  const rawText = data.candidates[0].content.parts[0].text
    .replace(/```json|```/g, '')
    .trim();
  return JSON.parse(rawText);
}

// Health check route (UptimeRobot ke liye)
app.get('/', (req, res) => res.send('FamPay Bot Active'));

// MacroDroid Webhook
app.post('/fampay-webhook', async (req, res) => {
  try {
    const { title, text } = req.body;
    const parsed = await parseNotification(title, text);

    if (!parsed.isPayment || !parsed.amount) {
      return res.status(200).send('Ignored non-payment notification');
    }

    let wallet = await Wallet.findOne({ id: 'main_wallet' });
    if (!wallet) wallet = await Wallet.create({ id: 'main_wallet' });

    if (parsed.type === 'debit') {
      wallet.balance -= parsed.amount;
      if (parsed.isInvestment) wallet.totalInvested += parsed.amount;
    } else if (parsed.type === 'credit') {
      wallet.balance += parsed.amount;
    }
    await wallet.save();

    const category = parsed.isInvestment
      ? 'Investment'
      : parsed.type === 'debit'
      ? 'Kharcha'
      : 'Received';

    const msg =
      `*FamPay Update*\n` +
      `Kahan: ${parsed.merchant} (${category})\n` +
      `Amount: ₹${parsed.amount}\n` +
      `Abhi Total Balance: ₹${wallet.balance}\n` +
      `Total Investment: ₹${wallet.totalInvested}`;

    if (isWhatsAppReady && sock) {
      for (const num of PARENTS_NUMBERS) {
        await sock.sendMessage(`${num}@s.whatsapp.net`, { text: msg });
      }
    } else {
      console.log('WhatsApp not ready yet, skipped sending:', msg);
    }

    res.status(200).send('Updated & Sent');
  } catch (err) {
    console.error('Webhook Error:', err);
    res.status(500).send('Error');
  }
});

const PORT = process.env.PORT || 3000;
mongoose
  .connect(MONGO_URI)
  .then(() => {
    console.log('MongoDB Connected');
    app.listen(PORT, () => {
      console.log(`Server running on ${PORT}`);
      startWhatsApp();
    });
  })
  .catch((err) => {
    console.error('MongoDB Connection Failed! Check MONGO_URI:', err.message);
    process.exit(1);
  });
              
