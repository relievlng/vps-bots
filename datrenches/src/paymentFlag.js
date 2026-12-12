// Payment mode's switch: data/payment-mode.json. While it says { "on": true } the bots start in payment mode
// (payment.js) instead of normally (bots.js): all three stay online, but every panel, card and reply in Discord says the
// payment was not received, and the logs stop. Bot Control (the website) and PAYMENT-MODE.bat flip it; running bots
// notice within a few seconds and restart in the other mode (run-bot.ps1 starts them again 10 seconds later).
// The file: { "on": true, "since": "<ISO time>", "by": "<who>", "message": "<optional text instead of the default>" }
import fs from 'node:fs';
import path from 'node:path';

export const PAYMENT_FILE = path.resolve('data', 'payment-mode.json');
/** What payment mode changed in Discord (each message as it was), so the normal bots can put it back */
export const HOLD_FILE = path.resolve('data', 'payment-hold.json');
/** Every other message the bots posted (log cards, welcome cards…), as it was: one file per channel (paymentSweep.js) */
export const SWEEP_DIR = path.resolve('data', 'payment-hold');
/** A copy of the last round's saved messages, kept after they're put back, just in case */
export const LAST_DIR = path.resolve('data', 'payment-hold-last');
/** How far swapping (payment mode) or putting back (normal start) is, for Bot Control and PAYMENT-MODE.bat */
export const PROGRESS_FILE = path.resolve('data', 'payment-progress.json');

export const DEFAULT_MESSAGE = 'Payment was not received. Please contact the bot owner @pmxl for assistance.';
/** Who the notice says to contact: the bots' owner on Discord. Its "Contact @pmxl" button opens their profile */
export const CONTACT = { name: 'pmxl', id: '143398015451791360' };
/** The bots' status line in the member list while payment mode is on (Discord allows 128 characters) */
export const PRESENCE_TEXT = '⚠️ Payment not received · contact @pmxl';

/**
 * The switch: { on, since, by, message }. A missing file is { on: false }. null when the file is there but can't be
 * read right now (half written, or not JSON): callers keep the mode they're in.
 */
export function readPaymentMode() {
  let text;
  try {
    text = fs.readFileSync(PAYMENT_FILE, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? { on: false, since: null, by: null, message: null } : null;
  }
  try {
    const j = JSON.parse(text.replace(/^﻿/, '')); // Windows tools may put a byte order mark in front
    if (!j || typeof j !== 'object') return null;
    const message = typeof j.message === 'string' && j.message.trim() ? j.message.trim().slice(0, 1000) : null;
    return { on: j.on === true, since: typeof j.since === 'string' ? j.since : null, by: typeof j.by === 'string' ? j.by : null, message };
  } catch {
    return null;
  }
}

/**
 * Calls onSwitch(state) once, as soon as the switch asks for the other mode than the one running (runningOn: is
 * payment mode on in this program). Checks every 2 seconds, and right away: it may have changed during start-up.
 */
export function watchPaymentMode(runningOn, onSwitch) {
  let switched = false;
  const check = () => {
    const state = readPaymentMode();
    if (switched || !state || state.on === runningOn) return;
    switched = true;
    fs.unwatchFile(PAYMENT_FILE, check);
    onSwitch(state);
  };
  fs.watchFile(PAYMENT_FILE, { interval: 2000, persistent: false }, check);
  check();
}
