# WhatsApp copy refresh — Batch 75

## Status-first pilot

The v4 order and confirmation templates use the headline, shop with a single product and remaining quantity, supporting detail and order reference. Only the URL template receives the private path in slot 5. The v2 note prompt uses the customer and compact product label, retaining the existing guide, quote-reply and SKIP flow. The pilot checks each template for approved Utility status separately. Unapproved layouts and old outbox records fall back to the prior approved routes.

## Product-aware order updates

Review the v2 drafts in `whatsapp-order-journey-update-v2.json` and `whatsapp-delivery-confirmation-v2.json` as Utility templates. Keep receipt media unchanged. Slot 1 is the shop, 2 is the item summary, 3 is the status and 4 is the reference. Only the URL template receives slot 5. The outbox keeps the private journey URL in slot 5 for matching inbound replies and the item summary in slot 6 for internal use.

The first release uses an account-keyed pilot identifier for the designated tester. Check Utility approval at runtime before sending v2. Override with TWILIO_ORDER_V2_TEST_PHONE (E.164), TWILIO_ORDER_UPDATE_V2_SID and TWILIO_RECEIPT_CONFIRMATION_V2_SID if needed. The original layouts receive item context in the status text when available. Test with a paid, linked demo order and delivery consent before marking in transit. Check that the button reply records a WhatsApp confirmation and that the seller sees it after returning to Deliveries. Set TWILIO_ORDER_V2_TEST_PHONE to disabled to force the original layouts.

## Earlier guidance

Source: Loyal Loop Issues Google Doc, page 1 report 3, reviewed 14 September 2026.

Messages should read like a useful shop conversation: a short greeting, a factual update, one next action and a separate link or button. Avoid long paragraphs, repeated Loyal Loop labels, vague status claims and phrases such as “stay with the journey”. Keep order references, invitation expiry, quote-reply instructions, verification and STOP/SKIP controls where relevant.

Manual customer nudges, delivery/balance reminders, invitation copy and app-generated WhatsApp share links now follow this pattern. Development Sandbox receipt, order, delivery, reminder, owner digest, invitation and customer-memory messages use matching paragraph structure. Receipt creation alone never implies payment confirmation. Custom merchant-authored follow-up templates remain merchant content; the existing short default thank-you/arrival/restock messages already fit this direction.

## Production template drafts — not activated

Production text and buttons live in Twilio/WhatsApp Content templates. Changing local Sandbox code does not revise an approved Content SID. The contracts in `PROVIDER_SETUP.md` still describe the current configured versions. The following replacement copy is prepared for provider review; retain their variable maps, secure URL/media fields, classification and send/consent gates. Do not activate new SIDs before approval and a controlled recipient acceptance check.

**Receipt** (button: View receipt)

```text
Hi {{1}} 👋

Your receipt from {{2}} is ready.
Receipt {{3}}

Open it below whenever you need it.
```

**Order and delivery update** (button: View order)

```text
Hi {{1}} 👋

{{2}} · Order {{3}}
{{4}}

See the latest update below.
```

**Customer memory** (keep the existing quote-reply guide image)

```text
Hi {{1}} 👋
{{2}}'s delivery is confirmed ✅

Anything to remember for next time?

Press and hold this message, tap Reply, then add a quick customer note.
Reply SKIP if there is nothing to save.
```

**Owner digest** (button: Open today's tasks)

```text
Morning {{1}} 👋

Here's today at {{2}}:
{{3}}

Reply STOP to stop these updates.
```

**Founding Circle invitation** (button: Set up your shop)

```text
Hi {{1}} 👋

You're invited! Bring {{2}} into the Loyal Loop Founding Circle.

Set up your shop before {{4}}.
If now isn’t the right time, no action is needed.
```

The reminder contract uses the recipient name, shop name and actual reminder text: keep those facts in separate paragraphs. Authentication codes retain the current expiry and anti-sharing warning; do not add playful ambiguity to security messages. Production formatting remains an explicit external blocker for the source report until replacement templates are approved and activated. No template submission, provider configuration or live message send occurred in Batch 75.
