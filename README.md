# Archetype Draft

A team game for product managers. Everyone answers two rounds: 17 work situations that decide their archetype, then the 20-item Mini-IPIP (a public-domain, research-validated Big Five measure) that measures their four stats. They get a class (or an honest "blend"), measured stats, a stress mode from their own answers, and an animated character. The shared team deck then powers Guess Who, boss-battle scenarios and a team charter: a team compass, a pressure forecast, a who-to-call playbook, voted house rules and signed promises.

It's a static site (no build step) hosted on **Vercel**, with **Supabase** for the shared team deck.

## Files

| File | What it is |
|---|---|
| `index.html` | The whole game. |
| `supabase-adapter.js` | Connects the game to Supabase: anonymous sign-in, live updates, names, organizer sign-in. |
| `config.js` | Your Supabase URL and anon key. Empty means offline mode. |
| `supabase/schema.sql` | Database tables and security rules. Run once in Supabase. |

## Setup

### 1. Supabase

1. Create a project at [supabase.com](https://supabase.com) (the free tier is plenty).
2. **Turn on anonymous sign-ins:** Authentication → Sign In / Providers → **Allow anonymous sign-ins**. Players don't need emails or passwords; they just type their name.
3. **Create the tables:** SQL Editor → New query → paste all of `supabase/schema.sql` → **Run**.
4. **Set your organizer passphrase.** In a new SQL Editor query, run this with your own passphrase. Don't commit it anywhere; this repo is public.

   ```sql
   insert into public.app_secret (singleton, pass_hash)
   values (true, extensions.crypt('YOUR-PASSPHRASE', extensions.gen_salt('bf')))
   on conflict (singleton) do update set pass_hash = excluded.pass_hash;
   ```

5. Copy your **Project URL** and **anon public key** from Project Settings → API into `config.js`, then commit and push. The anon key is meant to be public; the row-level security rules in `schema.sql` protect the data.

### 2. Vercel

1. At [vercel.com](https://vercel.com), **Add New → Project** and import the `bertharo/teamgame` repo.
2. Leave the framework preset as **Other** with no build command, and deploy.
3. Every push to `main` redeploys automatically.

### 3. Run a session

1. To clear the deck between sessions, open **Team deck → Reset all cards** and enter your organizer passphrase. It's remembered on that device afterwards.
2. Send the link to your team. Each person takes the questionnaire, picks a character, types their name and saves.
3. Play **Guess who** and **Boss battle**, explore **Each other** (who to ask for what, how to work with each person, how any two people fit), then finish with the **Team charter**: vote on house rules and sign.
4. Click **Download team PDF** (Team charter tab) and choose **Save as PDF** in the print window. The report has a cover, team overview, house rules and playbook, the team directory, a page per person, signed promises, and the method and sources.

## How the data is protected

- Everyone gets an anonymous account tied to their browser. Each person can only create, change or delete their own card, votes and charter entry.
- Only the organizer (whoever enters the passphrase) can delete other people's cards, through **Reset all cards**.
- Anyone with the link can join and add a card, so share the link with your team only.
- A player who clears their browser data gets a new identity. Their old card stays until they or the organizer remove it.

## Local testing

```bash
python3 -m http.server 4567
```

Then open http://localhost:4567. With an empty `config.js` the game runs offline: cards stay in that browser, and **Preview with a sample team** shows the full deck, Guess Who and charter.

## Team spaces

Every team gets a private space with its own invite link and organizer key. Players only ever see teams they've joined.

- **Set up:** run `supabase/teams.sql` once (it adds new tables and leaves the original ones alone). To bring the original single-team deck across, run `supabase/migrate-team1.sql` once; it copies the data into "Our PM team" and prints its join code. Existing players keep their identity and land in that team automatically.
- **Directory:** run `supabase/teams-directory.sql` too. People pick their team from a list of names (never cards) and enter the team's PIN, or use the team's invite link.
- **Create a team:** anyone can, from the start screen: a name, a question pack and a PIN of 6+ characters. They become its organizer and get an invite link plus a one-time organizer key. Names are unique; each person can create up to 5 teams.
- **Organizers** can set or change their team's PIN from the team bar (**Set join PIN**). Reset all cards asks for that team's organizer key and only affects that team.
- **Packs:** Product management, Go-to-market and Nursing. Packs change wording only (situations, scenarios, playbook, class flavor, tips); every option scores the same classes, so the calibrated scoring holds across packs. The Nursing pack states it is not a clinical competency or performance assessment.

## How the scoring works

- **Class (Round 1):** situational-judgment answers, blended 75/25 with trait fit from Round 2. Results are labelled *clear*, *leaning* or *blend*; the cutoffs were calibrated by simulation so "clear" results recovered the intended class about 99% of the time.
- **Stats (Round 2):** Mini-IPIP trait means on a 1–10 scale. Strategize = openness/intellect, Execute = conscientiousness, Influence = extraversion, Connect = agreeableness. Rated one statement at a time, so stats compare fairly across people (unlike point budgets, which are ipsative).
- **Stress:** the stress mode comes from the player's own pressure answers; stress reactivity comes from the emotional-stability items.
- **Peer view:** in Guess who, teammates pick the strength they see most in each person (other-ratings predict work performance better than self-ratings; Connelly & Ones, 2010).

## Upgrading an existing Supabase project

Re-run `supabase/schema.sql` in the SQL Editor. It is idempotent and adds the `peer` collection used for teammate picks.

## Research behind it

Belbin team roles, Gallup CliftonStrengths domains, Hogan derailers (grouped per Horney), Vazire's self-other knowledge model, Edmondson and Google's Project Aristotle on psychological safety, Woolley et al. on collective intelligence, Bell's team-composition meta-analysis and Goleman's leadership styles. Details are in the in-game Field guide.
