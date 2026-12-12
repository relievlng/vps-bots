// Starts the three Da Trenches bots: normally (bots.js), or in payment mode (payment.js) while data/payment-mode.json
// says { "on": true }: online, but every card and reply says the payment was not received, and the logs stop.
// Flipping the switch (Bot Control, or PAYMENT-MODE.bat) makes the running program stop, and run-bot.ps1 starts it
// again 10 seconds later in the other mode.
import { readPaymentMode } from './paymentFlag.js';

const mode = readPaymentMode();
if (!mode) console.warn('[payment] data/payment-mode.json could not be read, so the bots start normally.');
if (mode?.on) await import('./payment.js');
else await import('./bots.js');
