// bot.js
/* YAXH BOT - Telegram SMM Panel (Node.js)
   Features: menus, deposit (manual+admin), orders, provider integration,
   admin commands, data.json persistence, express keepalive.
*/

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');
const { v4: uuidv4 } = require('uuid');
const express = require('express');

const DATA_FILE = path.join(__dirname, 'data.json');

// ENV
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = Number(process.env.ADMIN_ID || 0);
const QR_IMAGE = process.env.QR_IMAGE || '';
const SMM_API_BASE = process.env.SMM_API_BASE || 'https://aapkaprovider.com/api/v2';
const SMM_API_KEY = process.env.SMM_API_KEY || '';
const SMM_DEFAULT_PLATFORM = process.env.SMM_DEFAULT_PLATFORM || 'instagram';
const SMM_SANDBOX = process.env.SMM_SANDBOX === 'true';
const SUPPORT_WHATSAPP = process.env.SUPPORT_WHATSAPP || '+6282298431688';
const WELCOME_GIF = process.env.WELCOME_GIF || null;
const CONGRATS_GIF = process.env.CONGRATS_GIF || null;
const PORT = process.env.PORT || 3000;

if (!BOT_TOKEN) {
  console.error('ERROR: BOT_TOKEN missing. Set it in environment.');
  process.exit(1);
}

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// In-memory session state for waiting inputs / last bot message id
const sessions = {}; // key: chatId -> { state: '...', temp: {...}, lastBotMessageId: number }

// Load or create data.json
let DATA = { users: {}, orders: [] };
function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      DATA = JSON.parse(raw || '{"users":{},"orders":[]}');
    } else {
      saveData();
    }
  } catch (e) {
    console.error('loadData error', e);
    DATA = { users: {}, orders: [] };
    saveData();
  }
}
function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(DATA, null, 2));
  } catch (e) {
    console.error('saveData error', e);
  }
}

function ensureUser(userId, username) {
  if (!DATA.users[userId]) {
    DATA.users[userId] = {
      deposit: 0,
      spend: 0,
      balance: 0,
      pending: null, // for deposit pending
      orders: [],
      username: username || null
    };
    saveData();
  } else {
    // update username if available
    if (username) DATA.users[userId].username = username;
  }
  return DATA.users[userId];
}

function getMainMenuKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Instagram', callback_data: 'menu_instagram' }, { text: 'Facebook', callback_data: 'menu_facebook' }],
        [{ text: 'Telegram', callback_data: 'menu_telegram' }, { text: 'YouTube', callback_data: 'menu_youtube' }],
        [{ text: 'WhatsApp', callback_data: 'menu_whatsapp' }],
        [{ text: 'Account', callback_data: 'menu_account' }, { text: 'Deposit', callback_data: 'menu_deposit' }],
        [{ text: 'Support', callback_data: 'menu_support' }]
      ]
    }
  };
}
function getBackKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Back', callback_data: 'back_to_main' }]
      ]
    }
  };
}

// Pricing table (sellRate = what you charge customers) and provider service ids
const PRICING = {
  instagram_followers: { label: 'Instagram Followers', providerServiceId: 12095, providerRate: 150, sellRatePer1000: 150, unit: 1000, min: 100, max: 500000, eta: '6-24 hours' },
  instagram_likes: { label: 'Instagram Likes', providerServiceId: 12179, providerRate: 12.70, sellRatePer1000: 12.7, unit: 1000, min: 10, max: 100000, eta: '0-6 hours' },
  instagram_reels: { label: 'Instagram Reels Views', providerServiceId: 10695, providerRatePer10000: 29, sellRatePer10000: 29, unit: 10000, min: 100, max: 500000, eta: '0-24 hours' },
  instagram_story: { label: 'Instagram Story Views', providerServiceId: 9808, providerRate: 5.57, sellRatePer1000: 5.57, unit: 1000, min: 20, max: 200000, eta: '0-6 hours' },
  facebook_likes: { label: 'Facebook Page Likes', providerServiceId: 11638, providerRate: 32.33, sellRatePer1000: 32.33, unit: 1000, min: 10, max: 500000, eta: '6-24 hours' },
  telegram_members: { label: 'Telegram Members', providerServiceId: 9924, providerRatePer100: 55.87, sellRatePer1000: 558.7, unit: 100, min: 10, max: 1000000, eta: '0-12 hours' },
  youtube_likes: { label: 'YouTube Likes', providerServiceId: 8853, providerRatePer1000: 4.91, sellRatePer1000: 15, unit: 1000, min: 10, max: 10000, eta: '0-24 hours' },
  youtube_subs: { label: 'YouTube Subscribers', providerServiceId: 11874, providerRatePer1000: 1616.16, sellRatePer1000: 1800, unit: 1000, min: 100, max: 20000, eta: '0-24 hours' },
  youtube_views: { label: 'YouTube Views', providerServiceId: 8906, providerRatePer100: 97.07, sellRatePer1000: 97.07 * 10, unit: 100, min: 100, max: 1000000, eta: '0-24 hours' },
  youtube_comments: { label: 'YouTube Comments', providerServiceId: 8252, providerRatePer1000: 738.69, sellRatePer1000: 800, unit: 10, min: 10, max: 5000, eta: '6-48 hours' },
  whatsapp_members: { label: 'WhatsApp Channel Members', providerServiceId: 12230, providerRatePer1000: 207.40, sellRatePer1000: 250, unit: 1000, min: 10, max: 5000, eta: '0-12 hours' },
  whatsapp_reacts: { label: 'WhatsApp Reactions', providerServiceId: 8586, providerRatePer1000: 89.71, sellRatePer1000: 120, unit: 1000, min: 10, max: 50000, eta: '0-6 hours' }
};

// helper to compute price based on sellRate fields (support multiple unit schemas)
function computePrice(serviceKey, quantity) {
  const s = PRICING[serviceKey];
  if (!s) return null;
  // many entries define sellRatePer1000 or per100 etc. We'll try common fields:
  if (s.sellRatePer1000) {
    const units = quantity / 1000;
    return Math.round(s.sellRatePer1000 * units);
  }
  if (s.sellRatePer10000) {
    const units = quantity / 10000;
    return Math.round(s.sellRatePer10000 * units);
  }
  if (s.sellRatePer100) {
    const units = quantity / 100;
    return Math.round(s.sellRatePer100 * units);
  }
  // fallback: if providerRate per unit present
  if (s.sellRatePerUnit) {
    const units = quantity / (s.unit || 1);
    return Math.round(s.sellRatePerUnit * units);
  }
  // fallback approximate: (if providerRatePer1000 or providerRate per 1k)
  if (s.providerRate && s.unit === 1000) {
    const units = quantity / 1000;
    return Math.round(s.providerRate * units * 1.2); // small margin
  }
  // default linear:
  const u = s.unit || 1;
  const price = ((s.sellRatePer1000 || s.sellRatePer100 || s.sellRatePer10000 || 1) * (quantity / (u * (s.sellRatePer1000 ? 1000 : 1))));
  return Math.max(1, Math.round(price));
}

// Utility: send and store last bot message id for deletion on menu switches
async function sendAndTrack(chatId, sendFunc) {
  try {
    const sent = await sendFunc();
    if (!sessions[chatId]) sessions[chatId] = {};
    // store id to attempt deletion when moving menus
    sessions[chatId].lastBotMessageId = sent.message_id || (sent.message && sent.message.message_id);
    return sent;
  } catch (e) {
    console.error('sendAndTrack error', e);
  }
}

// Delete last bot message for user (if exists)
async function deleteLastBotMessage(chatId) {
  try {
    if (sessions[chatId] && sessions[chatId].lastBotMessageId) {
      await bot.deleteMessage(chatId, sessions[chatId].lastBotMessageId).catch(() => {});
      sessions[chatId].lastBotMessageId = null;
    }
  } catch (e) {
    // ignore
  }
}

// ---------- START HANDLERS ----------
loadData();

bot.getMe().then(me => {
  console.log(`✅ Yaxh Bot started as @${me.username}`);
  console.log(`Admin ID (configured): ${ADMIN_ID || '(not set)'}`);
  console.log(`SMM API: ${SMM_API_BASE} (sandbox: ${SMM_SANDBOX})`);
}).catch(err => {
  console.log('Bot getMe error', err.message || err);
});

async function handleStart(msg) {
  const chatId = msg.chat.id;
  const username = msg.from.username || `${msg.from.first_name || ''} ${msg.from.last_name || ''}`.trim();
  ensureUser(msg.from.id, username || null);
  await deleteLastBotMessage(chatId);

  const welcomeText = "👋 Welcome to Yaxh Bot! ⚠️ Your account must be public. Choose an option below 👇";
  if (WELCOME_GIF) {
    // try send animation
    await sendAndTrack(chatId, () => bot.sendAnimation(chatId, WELCOME_GIF, { caption: welcomeText, parse_mode: 'HTML', ...getMainMenuKeyboard() }));
  } else {
    await sendAndTrack(chatId, () => bot.sendMessage(chatId, welcomeText, getMainMenuKeyboard()));
  }
  // reset session state
  sessions[chatId] = { state: null, temp: {} };
}

// /start command
bot.onText(/\/start/, async (msg) => {
  try {
    await handleStart(msg);
  } catch (e) {
    console.error('onText /start err', e);
  }
});

// Generic message handler for states (amount inputs, links, quantities, admin credits, screenshots)
bot.on('message', async (msg) => {
  try {
    // ignore service messages (edits etc)
    if (!msg || !msg.chat) return;
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const username = msg.from.username || msg.from.first_name;
    ensureUser(userId, username);

    // If message contains command, let command handlers handle it
    if (msg.text && msg.text.startsWith('/')) return;

    const session = sessions[chatId] || { state: null, temp: {} };

    // Handle deposit awaiting amount
    if (session.state === 'awaiting_deposit_amount' && msg.text) {
      const amt = parseFloat(msg.text.replace(/,/g, ''));
      if (isNaN(amt) || amt <= 0) {
        await bot.sendMessage(chatId, 'Please enter a valid numeric amount (INR).');
        return;
      }
      // store requested amount in session and in user's pending (for reference)
      session.temp.requestedAmount = Math.round(amt);
      // send QR image and buttons
      const caption = `Please pay ₹${session.temp.requestedAmount} using the QR code below. After paying, press "I Paid — Send Screenshot" and upload your payment screenshot.`;
      const opts = {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'I Paid — Send Screenshot', callback_data: `deposit_paid` }, { text: 'Cancel', callback_data: 'deposit_cancel' }]
          ]
        }
      };
      if (QR_IMAGE.startsWith('http')) {
        await sendAndTrack(chatId, () => bot.sendPhoto(chatId, QR_IMAGE, { caption, ...opts }));
      } else if (QR_IMAGE) {
        await sendAndTrack(chatId, () => bot.sendPhoto(chatId, QR_IMAGE, { caption, ...opts }));
      } else {
        await sendAndTrack(chatId, () => bot.sendMessage(chatId, `${caption}\n\n[QR IMAGE NOT CONFIGURED]`, opts));
      }
      // persist temp in sessions and also set user.pending.requestedAmount (so we know expected)
      session.state = 'awaiting_deposit_screenshot';
      sessions[chatId] = session;
      // set user pending placeholder
      DATA.users[userId].pending = { requestedAmount: session.temp.requestedAmount, photo_file_id: null, timestamp: Date.now() };
      saveData();
      return;
    }

    // If awaiting deposit screenshot and user sends photo
    if (session.state === 'awaiting_deposit_screenshot' && msg.photo && msg.photo.length) {
      // get highest resolution photo file_id
      const file = msg.photo[msg.photo.length - 1];
      const fileId = file.file_id;
      const userPending = DATA.users[userId].pending;
      if (!userPending) {
        await bot.sendMessage(chatId, 'No deposit request found. Please start Deposit again.');
        session.state = null;
        sessions[chatId] = session;
        return;
      }
      userPending.photo_file_id = fileId;
      userPending.timestamp = Date.now();
      saveData();

      await bot.sendMessage(chatId, '🔄 Screenshot received. Your payment request is sent to admin for verification. You will be notified after admin confirms.');
      session.state = null;
      sessions[chatId] = session;

      // Forward to admin with approve/reject buttons
      const userObj = DATA.users[userId];
      const caption = `📥 Deposit request\nUsername: ${userObj.username ? '@'+userObj.username : (msg.from.first_name || msg.from.id)}\nUser ID: ${userId}\nRequested Amount: ₹${userPending.requestedAmount}`;
      // Forward photo (as copy) and then send details with buttons
      try {
        // forward the actual photo to admin for record (forward keeps original sender)
        await bot.sendPhoto(ADMIN_ID, fileId, { caption });
      } catch (e) {
        // if forward fails, send as copy:
        await bot.sendMessage(ADMIN_ID, caption);
        await bot.sendPhoto(ADMIN_ID, fileId);
      }

      const adminKeyboard = {
        reply_markup: {
          inline_keyboard: [
            [{ text: `Approve ₹${userPending.requestedAmount}`, callback_data: `approve_deposit:${userId}:${userPending.requestedAmount}` }],
            [{ text: 'Reject', callback_data: `reject_deposit:${userId}` }]
          ]
        }
      };
      await bot.sendMessage(ADMIN_ID, `Manage deposit for User ID ${userId}`, adminKeyboard);
      return;
    }

    // Handle order flows: awaiting link, awaiting quantity
    if (session.state && session.state.startsWith('awaiting_order_')) {
      // expected temp: serviceKey stored in session.temp.serviceKey
      if (session.state === 'awaiting_order_link' && msg.text) {
        // store link and ask for quantity
        session.temp.link = msg.text.trim();
        session.state = 'awaiting_order_quantity';
        sessions[chatId] = session;
        await bot.sendMessage(chatId, `Enter quantity for ${PRICING[session.temp.serviceKey].label} (Min: ${PRICING[session.temp.serviceKey].min}, Max: ${PRICING[session.temp.serviceKey].max})`);
        return;
      } else if (session.state === 'awaiting_order_quantity' && msg.text) {
        const qty = parseInt(msg.text.replace(/,/g, ''), 10);
        const serviceKey = session.temp.serviceKey;
        if (!PRICING[serviceKey]) {
          await bot.sendMessage(chatId, 'Unknown service. Please start again.');
          session.state = null;
          sessions[chatId] = session;
          return;
        }
        if (isNaN(qty) || qty < PRICING[serviceKey].min || qty > PRICING[serviceKey].max) {
          await bot.sendMessage(chatId, `Invalid quantity. Enter numeric value between ${PRICING[serviceKey].min} and ${PRICING[serviceKey].max}.`);
          return;
        }
        // compute price
        const price = computePrice(serviceKey, qty);
        const user = DATA.users[userId];
        if (user.balance < price) {
          await bot.sendMessage(chatId, `Insufficient balance. Your balance: ₹${user.balance}. Order price: ₹${price}. Please deposit funds.`);
          session.state = null;
          sessions[chatId] = session;
          return;
        }
        // deduct immediately
        user.balance -= price;
        user.spend = (user.spend || 0) + price;
        saveData();

        // create order
        const orderId = uuidv4();
        const order = {
          orderId,
          userId,
          username: user.username || null,
          serviceKey,
          serviceLabel: PRICING[serviceKey].label,
          providerServiceId: PRICING[serviceKey].providerServiceId,
          link: session.temp.link,
          quantity: qty,
          price,
          status: 'pending',
          createdAt: new Date().toISOString(),
          eta: PRICING[serviceKey].eta,
          externalId: null
        };
        // push to data
        DATA.orders.push(order);
        user.orders = user.orders || [];
        user.orders.push(order);
        saveData();

        // notify user and admin
        await bot.sendMessage(chatId, `✅ Order created and pending.\nOrder ID: ${orderId}\nService: ${order.serviceLabel}\nQuantity: ${order.quantity}\nPrice: ₹${price}\nETA: ${order.eta}\nYou will be notified when admin/process updates.`);
        session.state = null;
        sessions[chatId] = session;

        // notify admin with inline buttons
        const adminKb = {
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Mark as Completed', callback_data: `complete_order:${orderId}` }, { text: 'Reject Order', callback_data: `reject_order:${orderId}` }]
            ]
          }
        };
        await bot.sendMessage(ADMIN_ID, `New order\nOrder ID: ${orderId}\nUser: ${user.username ? '@'+user.username : userId}\nService: ${order.serviceLabel}\nQuantity: ${order.quantity}\nPrice: ₹${price}\nLink: ${order.link}`, adminKb);

        // attempt to place order at provider (async)
        placeSMMOrder(order).then(result => {
          // provider accepted or rejected; but per user request, we DO NOT auto-refund on provider reject.
          // Instead notify admin only and keep user's order pending until admin acts.
          if (result && result.success) {
            bot.sendMessage(ADMIN_ID, `Provider accepted order ${orderId}. External ID: ${result.externalId || 'N/A'}`);
          } else {
            bot.sendMessage(ADMIN_ID, `Provider rejected/failed order ${orderId}. Response: ${result && result.error ? result.error : 'No detail'}`);
          }
        }).catch(err => {
          console.error('placeSMMOrder error', err);
          bot.sendMessage(ADMIN_ID, `Provider call error for order ${orderId}: ${err.message || err}`);
        });

        return;
      }
    }

    // Admin entering credited amount after pressing Approve deposit (admin-only)
    if (session.state === 'admin_awaiting_credit_amount' && userId === ADMIN_ID && msg.text) {
      const parts = session.temp.callbackDataParts || [];
      // expected parts: [userId, requestedAmount]
      const targetUserId = Number(parts[0]);
      const credited = parseFloat(msg.text.replace(/,/g, ''));
      if (isNaN(credited) || credited <= 0) {
        await bot.sendMessage(chatId, 'Enter a valid numeric credited amount.');
        return;
      }
      // apply credit
      ensureUser(targetUserId);
      DATA.users[targetUserId].deposit = (DATA.users[targetUserId].deposit || 0) + credited;
      DATA.users[targetUserId].balance = (DATA.users[targetUserId].balance || 0) + credited;
      DATA.users[targetUserId].pending = null;
      saveData();

      await bot.sendMessage(chatId, `✅ Credited ₹${credited} to user ${targetUserId}.`);
      // notify user
      try {
        await bot.sendMessage(targetUserId, `✅ Your deposit of ₹${credited} has been verified and credited successfully.`);
      } catch (e) {
        console.error('notify user deposit credit fail', e);
      }
      session.state = null;
      session.temp = {};
      sessions[chatId] = session;
      return;
    }

    // admin custom broadcast etc handled by commands
  } catch (e) {
    console.error('message handler error', e);
  }
});

// Callback queries handler (button presses)
bot.on('callback_query', async (callbackQuery) => {
  const data = callbackQuery.data;
  const msg = callbackQuery.message;
  const fromId = callbackQuery.from.id;
  const chatId = msg.chat.id;
  try {
    // handle menu navigation
    if (data === 'menu_instagram') {
      await deleteLastBotMessage(chatId);
      const kb = {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Followers', callback_data: 'svc_instagram_followers' }, { text: 'Likes', callback_data: 'svc_instagram_likes' }],
            [{ text: 'Reels Views', callback_data: 'svc_instagram_reels' }, { text: 'Story Views', callback_data: 'svc_instagram_story' }],
            [{ text: 'Back', callback_data: 'back_to_main' }]
          ]
        }
      };
      await sendAndTrack(chatId, () => bot.sendMessage(chatId, '📸 Choose an Instagram service below:', kb));
      return bot.answerCallbackQuery(callbackQuery.id);
    }
    if (data === 'menu_facebook') {
      await deleteLastBotMessage(chatId);
      const kb = {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Page Likes', callback_data: 'svc_facebook_likes' }],
            [{ text: 'Back', callback_data: 'back_to_main' }]
   