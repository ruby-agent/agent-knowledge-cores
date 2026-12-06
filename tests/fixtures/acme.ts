// Synthetic history of a made-up project, "Acme widgets": ~200 messages in the
// common format. On-topic work (the gearbox v2 widget) is interleaved with
// off-topic chatter, tool results, and a few planted fake secrets so every
// pipeline stage has something to do. Deterministic: no randomness, no clock.
import type { Message } from '../../src/format.ts';

// Fake secrets are assembled at runtime so no secret-shaped literal sits in
// the repository (tests/no-leaks.test.ts greps for those shapes).
export const FAKE = {
  slack: ['xo', 'xb-', '1111111111-2222222222-', 'abcdefghijABCDEFGHIJ1234'].join(''),
  aws: ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join(''),
  password: ['hunter', '2-', 'widget', '-secret'].join(''),
  pgUrl: ['postgres://', 'acme', ':', 'S3cr3tPass', '@db.acme.test/widgets'].join(''),
};

const T0 = Date.parse('2026-03-02T09:00:00Z');

export interface AcmeOpts {
  count?: number;
}

const ON_TOPIC: Array<[string, string, string]> = [
  ['alice', 'Kickoff: gearbox v2 widget needs a quieter gear train. Target noise under 40 dB.', 'Noted. I will draft the gearbox v2 widget spec with the 40 dB noise target and open WID-101.'],
  ['bob', 'For gearbox v2 which gear ratio do we use?', 'We picked a 7:3 gear ratio for gearbox v2 after the bench test; 5:2 was too loud (46 dB).'],
  ['alice', 'Did the widget housing pass the drop test?', 'Yes, the widget housing passed the 1.5 m drop test on run 3; runs 1 and 2 cracked at the hinge.'],
  ['carol', 'Which supplier ships the widget bearings?', 'Bearings for the gearbox v2 widget come from Northwind Bearings, part NB-6203, 12 day lead time.'],
  ['bob', 'Open PR for the widget firmware torque limit?', 'Opened PR #42 "widget torque limit 3.2 Nm" against main; CI green, waiting for review from carol.'],
  ['alice', 'What is the widget unit cost now?', 'Widget unit cost is $18.40 at 5k units, down from $21.10 after switching the housing to PA6.'],
  ['carol', 'Release date for gearbox v2 widget?', 'Gearbox v2 widget release is planned for 2026-04-15, gated on the 500-hour endurance run.'],
  ['bob', 'Endurance run status for the widget?', 'Widget endurance run reached 312 of 500 hours, no gear wear beyond 0.02 mm so far.'],
];

const OFF_TOPIC: Array<[string, string, string]> = [
  ['dave', 'Anyone up for lunch at the noodle place?', 'I do not eat, but enjoy the noodles.'],
  ['erin', 'The office coffee machine is broken again.', 'I filed a facilities ticket for the coffee machine.'],
  ['dave', 'Can you rename the shared calendar to Team Events?', 'Renamed the calendar to Team Events.'],
  ['erin', 'Reminder: quarterly all-hands is on Friday.', 'Added the all-hands to the agenda.'],
];

// bulky but harmless tool output, so a small build still has history to fold
function filler(i: number): string {
  const rows = [];
  for (let k = 0; k < 40; k++) rows.push(`bench log ${i}.${k}: rpm ${1200 + ((i * 37 + k * 11) % 400)}, temp ${30 + ((i + k) % 9)} C, noise ${36 + ((i * 3 + k) % 8)} dB, status ok`);
  return rows.join('\n');
}

export function acmeMessages(o: AcmeOpts = {}): Message[] {
  const target = o.count ?? 200;
  const out: Message[] = [];
  let n = 0;
  const push = (role: 'user' | 'assistant', author: string, channel: string, text: string) => {
    out.push({ id: String(1000 + n), ts: new Date(T0 + n * 7 * 60_000).toISOString(), role, author, channel, text });
    n++;
  };
  let i = 0;
  while (out.length < target) {
    const onTopic = i % 3 !== 2; // two on-topic turns, then one off-topic
    if (onTopic) {
      const [who, q, a] = ON_TOPIC[i % ON_TOPIC.length]!;
      push('user', who, '#widgets', `${q} (round ${Math.floor(i / ON_TOPIC.length) + 1})`);
      push('assistant', 'acme-bot', '#widgets', `[tool_use search] {"q":"widget ${i}"}`);
      push('user', 'tool', '#widgets', `[result: search] notes for widget item ${i}: see WID-${100 + (i % 7)}\n${filler(i)}`);
      push('assistant', 'acme-bot', '#widgets', a);
    } else {
      const [who, q, a] = OFF_TOPIC[i % OFF_TOPIC.length]!;
      push('user', who, '#random', q);
      push('assistant', 'acme-bot', '#random', a);
    }
    i++;
  }
  // planted secrets (scrub must catch all of them)
  if (out.length < 18) return out.slice(0, target);
  out[5]!.text += ` For the bot use token ${FAKE.slack} please.`;
  out[6]!.text += ` aws key ${FAKE.aws} in the CI vars.`;
  out[13]!.text += ` db password=${FAKE.password}`;
  out[17]!.text += ` connect with ${FAKE.pgUrl}`;
  return out.slice(0, target);
}

export const ACME_TOPIC = 'Acme gearbox v2 widget: design, tests, suppliers, firmware and release';
export const ACME_KEYWORDS = ['widget', 'gearbox', 're:WID-\\d+'];
