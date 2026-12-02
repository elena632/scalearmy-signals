# Phone waterfall — one-time setup

Step 3 "Run phone waterfall" sends contacts missing a phone through
LeadMagic → Prospeo → People Data Labs. Every number found is checked by
Trestle Real Contact; numbers Trestle rejects count as missing and go to the
next provider. API keys stay in Supabase and never appear in the web page.

## 1. Add the new columns
Supabase → SQL Editor → paste `supabase/waterfall_columns.sql` → Run.

## 2. Save the API keys as secrets
Supabase → Edge Functions → Secrets (Project Settings → Edge Functions) → add:

| Name | Value |
|---|---|
| `LEADMAGIC_API_KEY` | LeadMagic key |
| `PROSPEO_API_KEY` | Prospeo key |
| `PDL_API_KEY` | People Data Labs key |
| `TRESTLE_API_KEY` | Trestle key |

A provider with no key is skipped. Trestle is required.

## 3. Deploy the function
Supabase → Edge Functions → Deploy a new function → Via editor →
name it exactly `phone-waterfall` → paste `supabase/functions/phone-waterfall/index.ts` → Deploy.
Leave "Verify JWT" on (the function also checks that you're signed in).

## 4. Try it on a few people
Open the dashboard (the Vercel preview for this branch), sign in, Step 3 →
Run phone waterfall. Press Stop after the first batch to check results.
Each contact's `waterfall_note` column shows what every provider returned.

## What counts as a real number
Set at the top of `index.ts`: Trestle `is_valid` must be true, contact grade
A/B/C, and activity score above 30 (Trestle: ≤30 = likely disconnected).
