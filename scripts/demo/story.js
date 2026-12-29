'use strict';
// The demo's made-up project: Bean Street, an online coffee shop with four services and a
// Claude session for each. `files` are committed first; `replies` are played in order, one
// per message sent. A step is text Claude says, or an edit that is really made to the file.
module.exports = [
  {
    dir: 'orders-api', title: 'Gift card API', sid: '11111111-1111-4111-8111-111111111111', used: 61000,
    files: {
      'src/routes.js': "const express = require('express');\nconst orders = require('./orders');\n\nconst router = express.Router();\n\nrouter.post('/orders', orders.create);\nrouter.get('/orders/:id', orders.show);\n\nmodule.exports = router;\n",
      'src/orders.js': "exports.create = async (req, res) => { /* … */ };\nexports.show = async (req, res) => { /* … */ };\n",
    },
    history: [
      ['you', 'We want to sell gift cards. What do we need on the API side?'],
      ['claude', 'Two things: a gift_cards table with a code and a balance, and an endpoint that redeems a card against an order. The table is already in place from last week\'s migration, so the endpoint is what\'s left.'],
    ],
    replies: [
      [
        { say: 'I\'ll add the redeem endpoint and wire it into the routes.', wait: 2600 },
        { tool: 'Write', file: 'src/giftcards.js', wait: 3600, text: "const db = require('./db');\n\n// Take up to `amount` off a gift card. Returns what is still left to pay.\nexports.redeem = async (req, res) => {\n  const { code, amount } = req.body;\n  const card = await db.giftCards.findByCode(code);\n  if (!card || card.balance <= 0) {\n    return res.status(404).json({ error: 'This gift card is not valid.' });\n  }\n  const used = Math.min(card.balance, amount);\n  await db.giftCards.takeOff(card.id, used);\n  res.json({ used, leftToPay: amount - used, balance: card.balance - used });\n};\n" },
        { tool: 'Edit', file: 'src/routes.js', wait: 3200, edits: [["const orders = require('./orders');\n", "const orders = require('./orders');\nconst giftCards = require('./giftcards');\n"], ["orders.show);\n", "orders.show);\nrouter.post('/gift-cards/redeem', giftCards.redeem);\n"]] },
        { tool: 'Bash', what: 'npm test', result: '14 passed', wait: 4200 },
        { say: 'POST /gift-cards/redeem is ready and all 14 tests pass.\n\nOne question: if a card is worth more than the order, should the rest stay on the card?', wait: 1500 },
      ],
      [{ say: 'Good, that\'s how it works now: the rest stays on the card for next time. The reply includes the new balance, so the shop can show it.', wait: 2200 }],
    ],
  },
  {
    dir: 'web-shop', title: 'Gift card checkout', sid: '22222222-2222-4222-8222-222222222222', used: 38000,
    files: {
      'src/Checkout.jsx': "import { useState } from 'react';\nimport { Total } from './Total';\n\nexport function Checkout({ order }) {\n  return (\n    <form>\n      <Total amount={order.total} />\n      <button>Pay</button>\n    </form>\n  );\n}\n",
    },
    history: [
      ['you', 'Where would a gift card box go on the checkout page?'],
      ['claude', 'Right above the total, so customers see the price drop as soon as they enter a code. I can build it once the API endpoint is there.'],
    ],
    replies: [[
      { tool: 'Read', what: 'handover from "Gift card API"', wait: 2400 },
      { say: 'The endpoint is POST /gift-cards/redeem and it returns leftToPay and the new balance. I\'ll build the box on that.', wait: 2400 },
      { tool: 'Write', file: 'src/GiftCardBox.jsx', wait: 2600, text: "import { redeem } from './api';\n\nexport function GiftCardBox({ amount, onRedeemed }) {\n  const submit = async (e) => {\n    if (e.key !== 'Enter') return;\n    e.preventDefault();\n    onRedeemed(await redeem(e.target.value, amount));\n  };\n  return <input placeholder=\"Gift card code\" onKeyDown={submit} />;\n}\n" },
      { tool: 'Edit', file: 'src/Checkout.jsx', wait: 2600, edits: [["import { Total } from './Total';\n", "import { GiftCardBox } from './GiftCardBox';\nimport { Total } from './Total';\n"], ["  return (\n    <form>\n      <Total amount={order.total} />", "  const [toPay, setToPay] = useState(order.total);\n  return (\n    <form>\n      <GiftCardBox amount={toPay} onRedeemed={(r) => setToPay(r.leftToPay)} />\n      <Total amount={toPay} />"]] },
      { say: 'The checkout page now takes gift cards and updates the total.', wait: 9000 },
    ]],
  },
  {
    dir: 'payments', title: 'Fix double refunds', sid: '33333333-3333-4333-8333-333333333333', used: 94000,
    files: { 'src/refunds.js': "exports.refund = async (payment) => {\n  await bank.refund(payment.id, payment.amount);\n  await db.refunds.add(payment.id);\n};\n" },
    history: [
      ['you', 'Two customers got their money back twice yesterday. Can you find out why?'],
      ['claude', 'Found it: when the bank is slow to answer we try again, and both tries go through. The fix is to give each refund its own key, so the bank ignores the second one.'],
    ],
    replies: [[
      { say: 'I\'ll add the key and a test that tries the same refund twice.', wait: 2600 },
      { tool: 'Edit', file: 'src/refunds.js', wait: 4500, edits: [['await bank.refund(payment.id, payment.amount);', 'await bank.refund(payment.id, payment.amount, { key: `refund-${payment.id}` });']] },
      { tool: 'Bash', what: 'npm test', result: '22 passed', wait: 9500 },
      { say: 'Fixed. A refund that is tried twice now only goes through once, and there\'s a test for it.', wait: 6000 },
    ]],
  },
  {
    dir: 'notifications', title: 'Order emails', sid: '44444444-4444-4444-8444-444444444444', used: 22000,
    files: { 'templates/shipped.html': '<h1>Your coffee is on its way</h1>\n' },
    history: [
      ['you', 'Make the "your order has shipped" email friendlier.'],
      ['claude', 'Done: shorter, with the tracking link at the top and a brewing tip for the beans they ordered.'],
    ],
    replies: [],
  },
];
