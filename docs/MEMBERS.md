# Members

Box 0.33.0, SDK 0.22.0. The venue's members are the people who checked in. They belong to
the box, not to an app, so every app sees the same people.

Members are optional. A game that never asks about members works as before, and a visitor
who isn't a member can play everything.

## What a member is

| Field | Notes |
|---|---|
| `id` | 16 hex characters. The only thing games, events and logs carry. |
| `phone`, `email` | At least one. A number or an email belongs to one member. |
| `firstName` | What they typed at check-in. |
| `nickname` | What they like to be called. Not unique. Games show it. |
| `handle` | Optional gamer handle, unique at the venue (any case). |
| `firstSeen`, `lastSeen`, `visitCount` | Set by check-ins. |
| `consent.sms`, `consent.email` | `none`, `pending` or `yes`, with when. |
| `birthday` | Month and day only. |
| `ageChecked` | Staff saw ID: when, never what it said. |
| `points`, `pointsLog` | Never below zero; the last 50 changes with who made them. |
| `note`, `tags` | For staff. |
| `avatar` | A color and a short icon (an emoji). |
| `blocked` | Can't check in and isn't a member to apps. The record stays. |
| `language`, `profile` | A language code; up to 12 small text values. |
| `links` | One per connector (Clover, Square): its customer id and a short note. |
| `pin` | Optional, stored as a salted hash. Never leaves the box. |

The rules are in `packages/sdk/src/members.ts` (`MemberBook`). Core keeps the book in
`data/core/members.json` (owner-only), and the mock box keeps one in memory.

## Who can reach them

| Who | How it's allowed | What they get |
|---|---|---|
| Any app or game | manifest `"members": { "read": true }` | `bg.member(req)`: a display name, handle, avatar, "checked in today". Never contact. |
| A check-in app | manifest `"members": { "manage": true }` **and** the venue's OK (Settings → Members) | `bg.members`: the whole list, check-ins, PINs, points, member links. |
| A POS connector | integration permission `members`, approved under Settings → Smart home | Name and contact, its own link on each member, points, and changes on its stream. |
| A game or app that gives points (SDK 0.26.0) | manifest `"members": { "points": true }` **and** the venue's OK (Settings → Members → Who can give points) | `bg.members.awardPoints` / `pointsOf`: add points (1-10000 at a time) and read a balance. How many, and for what, is the app's own setting. |
| An app that puts something on a member's record (SDK 0.34.0, box 0.53.0) | manifest `"members": { "lookup": true }` **and** the venue's OK (Settings → Members → Who can find a member by phone) | `bg.members.lookup({ phone })` or `{ email }`: that one member's id, display name, "checked in today" and, for a phone lookup, the masked number. No list, no contact. At most 30 lookups a minute and 20 misses in 10 minutes per app (then 429), so it can't be used to walk the list. An app that manages members may call it too. |
| Staff | signed in to the box admin | Settings → Members: find, note, tags, block, points, clear a PIN, export, delete. |

## How a phone becomes a member's

1. The patron checks in (the check-in app calls `bg.members.recordVisit`).
2. The app shows a QR code of `bg.members.linkUrl(id)`: a link that works once, for 10 minutes.
3. The phone opens it. The gateway checks the link (signed by core), sets the `bg_member`
   cookie for the venue's address (180 days) and sends the phone on.
4. From then on the gateway adds `x-bargames-member: <id>` to that phone's requests to every
   app, and strips the cookie. `bg.member(req)` asks core who that is.

A removed or blocked member stops being one at core, so nothing has to be revoked on phones.
`/__bargames/member?out=1` forgets a phone.

## PINs

A member may set a PIN (4-8 digits), so knowing someone's number isn't enough to check in
as them. Core enforces it: a check-in for a member with a PIN needs it. Five wrong guesses
lock that member's PIN for 15 minutes. Staff can vouch for someone (`override`) or clear a
forgotten PIN in the box admin.

A check-in app that worked while the box was unreachable can replay those check-ins later
with their own time (`recordVisit(id, { at })`, SDK 0.23.0): up to a week back.

## Only at the venue

`"onSite": true` in a manifest (or the per-app "Only at the venue" switch in the box admin)
keeps an app for people who are there: on the venue's network, its public address, or a
whitelisted one. Open mode and the venue PIN don't count. Away from the venue the gateway
answers 403 and the games list doesn't offer the app. Staff and guest hosts still get in.

The check-in app declares it, so nobody checks in from home even when the venue lets
people play from anywhere.

## POS connectors (Clover, Square…)

The box doesn't talk to a POS. A connector is an integration (its own repo and container)
with the `members` permission:

- it hears `member` messages on its stream (`visit`, `created`, `updated`, `points`,
  `removed`), each with the member's id only;
- it reads the member (`box.members.get(id)`), finds or creates the matching customer over
  there, and stores that customer's id with `box.members.link(id, externalId, note?)`;
- it can add or take points (`box.members.award`).

Each connector has one link per member, keyed by the connector's own id
(`member.links.clover`). Two connectors can be installed side by side.

## Privacy

- Phone numbers and emails are never logged and never put in an event. Log lines carry ids.
- The box admin masks contact until staff press "Show number and email", and logs that it
  was shown (the id, not the contact).
- Members are in the box's settings backup. Use a passphrase on backups you keep.
- Deleting a member removes the record. Apps that stored the id get `undefined` for it.
