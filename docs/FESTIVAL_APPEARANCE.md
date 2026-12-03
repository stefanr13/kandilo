# Festival appearance

Parish admins and priests can open **Management → Event Setup → select an event → Appearance**. Save a new event's basics first. Archived events are read-only.

## Editing the page

- Start with Parish classic, Garden festival, Summer blue, or Evening gold, then adjust individual colors.
- Upload a banner and logo, or use HTTPS image links. JPEG, PNG, and WebP uploads up to 10 MB are automatically resized and re-encoded; transparent logos retain transparency. Images over 12,000 pixels on either side are rejected. Saved uploads are smaller than 5 MB.
- Adjust the banner crop, shading, height, text alignment, small label, and ticket/food button labels.
- Choose modern or classic headings, soft or square corners, and columns or a stacked page.
- Reorder sections with the arrow buttons. Hide or show the schedule and venue. Enable ticketing, food, and campaigns in their existing setup tabs.
- Inspect the desktop or mobile preview, then select **Save appearance**. Preview purchases, donations, and orders are disabled. **Discard changes** reloads the last saved design; **Reset styling** restores defaults while retaining the images.

The preview uses the public festival component and the event's published program/menu/tier/campaign records. Appearance changes remain local until saved. Saving appearance updates a published page on its next refresh (the public page polls every 30 seconds), or saves the design to a draft without publishing it. Event titles, descriptions, dates, and venue details remain in Basics. Text colors are selected automatically for contrast; banner text has a solid backing so the uploaded photograph cannot obscure it.

## Data and security

`eventPortals/{slug}` stores `appearance`, `appearanceRevision`, and the existing `heroImageURL`. The portable schema in `functions/src/shared/eventAppearance.ts` validates finite choices, bounded text, hex colors, section order, and HTTPS URLs. Legacy events receive defaults; malformed stored values fall back individually. Public callable responses normalize this object and omit unknown fields and the internal revision.

`saveEventAppearance` requires a verified non-anonymous account, fresh App Check, active admin/priest membership in the event's active parish, and the expected appearance revision. A transaction rejects conflicting saves. It changes only presentation fields and `updatedAt`; publishing, ticketing, payment readiness, inventory, and program configuration are unchanged. Saving Basics preserves the appearance and banner unless an older client explicitly submits a banner change, which advances the revision.

Images upload to `churches/{churchId}/event-graphics/{eventId}/{uuid}.webp` (or `.png` for a browser PNG fallback). The `uploadParishAsset` callable checks parish and event ownership, the staff member’s current role, parish and event status, file type, and size. It gives each upload a new filename. Storage rules allow direct reads from published events in active parishes. Staff can also retrieve draft graphics through `readParishAsset`. Objects cannot be overwritten or deleted by clients. Use public festival artwork only: Firebase download URLs are bearer links and are not a private document-sharing mechanism. Removing an image from a design removes its reference; it does not delete the old object or invalidate shared URLs.

Post attachments use the same callables with `kind: "postAttachment"`, a `churchId`, the post ID as `parentId`, and a `fileName`. Uploads include a base64 `content` and a `contentType`; reads return those two fields. Active parish members can read attachments to published posts. Only active parish admins and priests can upload or read draft attachments.

Public Firestore reads validate each record's field allowlist. Child records separately require a published event and active parish; they do not evaluate the full parent appearance schema, keeping composite rule evaluations within Firestore's limit. Direct client writes to event documents remain denied.

## Release and validation

Deploy the matching Functions (including `uploadParishAsset`, `readParishAsset`, `saveEventAppearance`, `saveEventPortalSetup`, `getPublicEventContent`, and `getFeaturedEventPortals`), Firestore/Storage rules, and web assets together. No new provider key or dependency is required. Run `cap:sync` to include the web editor in native builds.

Regression coverage includes malformed values and URLs, color contrast, section rendering/order, public field projection, unauthorized/inactive staff, simultaneous saves, preserving the design during Basics saves, public/draft image access, immutable uploads, cross-parish paths, unsupported MIME types, and upload size limits. Emulator validation and browser evidence are recorded in `FEATURE_COMPLETION.md`.
