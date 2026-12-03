const express = require('express');
const mongoose = require('mongoose');

const app = express();
app.use(express.json());

// Environment Variables (Render par set karne hain)
const MONGO_URI = process.env.MONGO_URI;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const META_TOKEN = process.env.META_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
// Maa aur Pitaji ke WhatsApp numbers (country code 91 ke saath, bina + ke)
const PARENTS_NUMBERS = ['91XXXXXXXXXX', '91YYYYYYYYYY']; 

mongoose.connect(MONGO_URI).then(() => console.log('MongoDB Connected'));

// Balance aur Investment save karne ka Schema
const WalletSchema = new mongoose.Schema({
  id: { type: String, default: 'main_wallet' },
  balance: { type: Number, default: 5000 }, // Apna starting FamPay balance yahan daalo
  totalInvested: { type: Number, default: 0 }
});
const Wallet = mongoose.model('Wallet', WalletSchema);

// 1. Gemini API se notification parse karna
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
  const rawText = data.candidates[0].content.parts[0].text.replace(/```json|```/g, '').trim();
  return JSON.parse(rawText);
}

// 2. Meta WhatsApp Cloud API se message bhejna
async function sendWhatsApp(to, messageText) {
  await fetch(`https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${META_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: to,
      type: 'text',
      text: { body: messageText }
    })
  });
}

// 3. MacroDroid Webhook Endpoint
app.post('/fampay-webhook', async (req, res) => {
  try {
    const { title, text } = req.body;
    const parsed = await parseNotification(title, text);

    if (!parsed.isPayment || !parsed.amount) {
      return res.status(200).send('Not a payment notification');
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

    const category = parsed.isInvestment ? 'Investment' : (parsed.type === 'debit' ? 'Kharcha' : 'Received');
    const msg = `FamPay Update:\n` +
                `Kahan: ${parsed.merchant} (${category})\n` +
                `Amount: ₹${parsed.amount}\n` +
                `Abhi Total Balance: ₹${wallet.balance}\n` +
                `Total Investment: ₹${wallet.totalInvested}`;

    for (const num of PARENTS_NUMBERS) {
      await sendWhatsApp(num, msg);
    }

    res.status(200).send('Updated & Sent');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error processing');
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
    
