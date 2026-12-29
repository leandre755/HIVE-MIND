import { describe, expect, it } from '@jest/globals';
import { SensitiveVault } from '../../../services/evaluation/armor/SensitiveVault.js';
import { scrubMessages } from '../../../services/evaluation/armor/scrubMessages.js';

const scrub = (text: string): string => new SensitiveVault().scrub(text);

// Assemblées à l'exécution : écrites en entier, elles déclencheraient le scan de secrets du dépôt.
const KEY_BODY = 'a1B2'.repeat(12);
const HEX = 'a1b2c3d4'.repeat(8);
const pemMark = (edge: string): string => `-----${edge} ${['PRIVATE', 'KEY'].join(' ')}-----`;
const PEM = `${pemMark('BEGIN')}\n${KEY_BODY}\n${KEY_BODY}\n${pemMark('END')}`;

describe('SensitiveVault : détection', () => {
  it.each([
    ['clé privée', PEM],
    ['clé privée coupée', `${pemMark('BEGIN')}\n${KEY_BODY}`],
    ['clé plus longue que prévu', `sk-${'a1B2'.repeat(80)}`],
    ['OpenAI', `sk-proj-${KEY_BODY}`],
    ['Anthropic', `sk-ant-api03-${KEY_BODY}`],
    ['OpenRouter', `sk-or-v1-${HEX}`],
    ['Google AI', `AIza${KEY_BODY}`],
    ['Google AI, nouveau format', `AQ.Ab8${KEY_BODY}`],
    ['Google OAuth', `ya29.${KEY_BODY}`],
    ['Google, secret client', `GOCSPX-${KEY_BODY}`],
    ['xAI', `xai-${KEY_BODY}`],
    ['Groq', `gsk_${KEY_BODY}`],
    ['Perplexity', `pplx-${KEY_BODY}`],
    ['NVIDIA', `nvapi-${KEY_BODY}`],
    ['Cerebras', `csk-${KEY_BODY}`],
    ['Hugging Face', `hf_${KEY_BODY}`],
    ['Replicate', `r8_${KEY_BODY}`],
    ['Fireworks', `fw_${KEY_BODY}`],
    ['Together', `tgp_v1_${KEY_BODY}`],
    ['Pinecone', `pcsk_${KEY_BODY}`],
    ['AWS', `AKIA${'A1B2'.repeat(4)}`],
    ['AWS Bedrock', `ABSK${KEY_BODY.repeat(3)}`],
    ['Azure', `a1B8Q~${KEY_BODY.slice(0, 34)}`],
    ['Alibaba', `LTAI${KEY_BODY.slice(0, 20)}`],
    ['DigitalOcean', `dop_v1_${HEX}`],
    ['Databricks', `dapi${HEX.slice(0, 32)}`],
    ['Supabase', `sb_secret_${KEY_BODY}`],
    ['GitHub', `ghp_${KEY_BODY}`],
    ['GitLab', `glpat-${KEY_BODY}`],
    ['npm', `npm_${KEY_BODY.slice(0, 36)}`],
    ['Notion', `ntn_${KEY_BODY}`],
    ['Slack', `xoxb-1234567890-${KEY_BODY}`],
    ['bot Telegram', `123456789:${KEY_BODY.slice(0, 35)}`],
    ['bot Discord', `M${KEY_BODY.slice(0, 25)}.a1B2c3.${KEY_BODY}`],
    ['SendGrid', `SG.${KEY_BODY.slice(0, 22)}.${KEY_BODY.slice(0, 43)}`],
    ['Stripe', `sk_live_${KEY_BODY}`],
    ['Shopify', `shpat_${HEX.slice(0, 32)}`],
    ['JWT', `eyJ${KEY_BODY}.eyJ${KEY_BODY}.${KEY_BODY}`],
  ])('masque un secret : %s', (_label, secret) => {
    expect(scrub(`avant ${secret}`)).toBe('avant [[HM_SECRET_1]]');
  });

  it.each([
    [`MISTRAL_KEY_1=${KEY_BODY}`, 'MISTRAL_KEY_1=[[HM_SECRET_1]]'],
    [`COHERE_API_KEY="${KEY_BODY}"`, 'COHERE_API_KEY="[[HM_SECRET_1]]"'],
    [`aws_secret_access_key = ${KEY_BODY}`, 'aws_secret_access_key = [[HM_SECRET_1]]'],
    [`{"api_key" : "${KEY_BODY}", "n": 1}`, '{"api_key" : "[[HM_SECRET_1]]", "n": 1}'],
    [`Authorization: Bearer ${KEY_BODY}`, 'Authorization: Bearer [[HM_SECRET_1]]'],
    ['postgres://bot:m0tdepasse@db.local/x', 'postgres://bot:[[HM_SECRET_1]]@db.local/x'],
  ])('reconnaît une clé sans préfixe à son nom : %s', (text, expected) => {
    expect(scrub(text)).toBe(expected);
  });

  it.each([
    '{"api_key":null,"account_id_123":"ok"}',
    '{"api_key":true,"user_token_1234":"x"}',
    '{"api_key":{"provider_id_42":"openai"}}',
    '{"api_key":[],"provider_id_42":"openai"}',
    '[{"api_key":null},"normal_value_123"]',
  ])('ne prend pas la suite du JSON pour la clé annoncée : %s', (json) => {
    expect(scrub(json)).toBe(json);
  });

  it('masque chaque clé d’une liste annoncée par son nom', () => {
    const other = KEY_BODY.toUpperCase();
    expect(scrub(JSON.stringify({ api_keys: [null, KEY_BODY, other], n: 'v1234567890123' }))).toBe(
      '{"api_keys":[null,"[[HM_SECRET_1]]","[[HM_SECRET_2]]"],"n":"v1234567890123"}',
    );
  });

  it.each([
    ['JID', '33612345678@s.whatsapp.net'],
    ['JID', '33612345678:12@s.whatsapp.net'],
    ['JID', '90366833332436@lid'],
    ['JID', '33612345678-1612345678@g.us'],
    ['EMAIL', 'jean.dupont+test@mail.exemple.co.uk'],
    ['IBAN', 'FR7630006000011234567890189'],
    ['IBAN', 'FR14 2004 1010 0505 0001 3M02 606'],
    ['IBAN', 'FR14 20041 01005 0500013M026 06'],
    ['IBAN', 'CI93 CI00 8011 1301 1342 9120 0589'],
    ['CARD', '4111111111111111'],
    ['CARD', '4111-1111-1111-1111'],
    ['CARD', '3782 822463 10005'],
    ['PHONE', '+33612345678'],
    ['PHONE', '+225 07 08 09 10 11'],
    ['PHONE', '+33 (0)6 12 34 56 78'],
    ['PHONE', '+1 (555) 123-4567'],
    ['PHONE', '0033 6 12 34 56 78'],
    ['PHONE', '06 12 34 56 78'],
    ['PHONE', '06\u00a012\u00a034\u00a056\u00a078'],
    ['PHONE', '0612345678'],
  ])('masque %s : %s', (kind, value) => {
    expect(scrub(`avant ${value}, après`)).toBe(`avant [[HM_${kind}_1]], après`);
  });

  it.each([
    ['carte 4111 1111 1111 1111 12/27 123', 'carte [[HM_CARD_1]] 12/27 123'],
    ['ref 12 4111 1111 1111 1111', 'ref 12 [[HM_CARD_1]]'],
    ['3782 822463 10005 4111 1111 1111 1111', '[[HM_CARD_1]] [[HM_CARD_2]]'],
    ['BE68 5390 0754 7034 PAYE', '[[HM_IBAN_1]] PAYE'],
    ['+225 07 08 09 10 11 2026', '[[HM_PHONE_1]] 2026'],
    ['+33612345678 2026', '[[HM_PHONE_1]] 2026'],
    ['Tél.06 12 34 56 78', 'Tél.[[HM_PHONE_1]]'],
    ['+33612345678 - 0698765432', '[[HM_PHONE_1]] - [[HM_PHONE_2]]'],
  ])('isole la donnée de ses voisins : %s', (text, expected) => {
    expect(scrub(text)).toBe(expected);
  });

  it.each([
    'le 05-12-2026 14:30',
    '2026-12-29T02:18:35.123Z',
    'npm i lodash@4.17.21 @types/node@22.1.0',
    'version 1.22.333.4444',
    'serveur 192.168.100.200:8080',
    '3f2b8c1e-9d4a-4f6b-8a2c-1234567890ab',
    '00000000-0000-0000-0000-000000000000',
    'commit 195243cce2e9a80d76c9b2e05611cbd860e323af',
    'carte refusée 4111 1111 1111 1112',
    'FR76 3000 6000 0112 3456 7890 188',
    'commande 123456789012',
    '[journal] 12 lignes lues',
    'total 1 234 567,89 EUR',
    'pages 01 à 09, lignes 100-250',
    'la classe sk-folding-cube-animation-wrapper',
    'MyVeryLongServiceClassNam.create.someVeryLongPropertyNameHere',
    `le fichier commence par ${pemMark('BEGIN')} puis la clé`,
    'const apiKey = process.env.MISTRAL_KEY_1;',
    '{"max_tokens":4096,"next_page_token":null,"key":"user:123:profile"}',
    'logo@2x.png',
    'ratio 3.0612345678',
  ])('laisse intact : %s', (text) => {
    expect(scrub(text)).toBe(text);
  });

  it('ne prend aucun horodatage en millisecondes pour une carte', () => {
    const stamps = Array.from({ length: 1000 }, (_, offset) => String(1_767_000_000_000 + offset));
    expect(stamps.filter((stamp) => scrub(stamp) !== stamp)).toEqual([]);
  });

  it('respecte la liste des valeurs à conserver', () => {
    const vault = new SensitiveVault(new Set(['support@exemple.fr']));
    expect(vault.scrub('support@exemple.fr ou jean@exemple.fr')).toBe(
      'support@exemple.fr ou [[HM_EMAIL_1]]',
    );
  });

  it.each([
    ['groupes de chiffres', '4 '],
    ['débuts de clé', `${pemMark('BEGIN')} !`],
    ['débuts d’IBAN', 'FR12 '],
    ['débuts de jeton', 'eyJabcdefghijk-'],
    ['adresses incomplètes', 'a.a-'],
    ['indicatifs', '00 '],
  ])('reste linéaire sur un texte conçu pour ralentir : %s', (_label, unit) => {
    const hostile = unit.repeat(Math.ceil(100_000 / unit.length));
    const start = performance.now();
    scrub(hostile);
    expect(performance.now() - start).toBeLessThan(4000);
  });
});

describe('SensitiveVault : jetons et réinsertion', () => {
  it('donne le même jeton à la même valeur, dans l’ordre d’apparition', () => {
    const vault = new SensitiveVault();
    expect(vault.scrub('a@x.fr b@x.fr a@x.fr')).toBe(
      '[[HM_EMAIL_1]] [[HM_EMAIL_2]] [[HM_EMAIL_1]]',
    );
    expect(vault.scrub('b@x.fr')).toBe('[[HM_EMAIL_2]]');
    expect(vault.counts()).toEqual({ EMAIL: 2 });
  });

  it('réinsère les données dans un texte, jamais les secrets', () => {
    const vault = new SensitiveVault();
    vault.scrub(`jean@exemple.fr sk-${KEY_BODY}`);
    expect(vault.restoreText('[[HM_EMAIL_1]] [[HM_SECRET_1]] [[HM_EMAIL_9]]')).toBe(
      'jean@exemple.fr [[HM_SECRET_1]] [[HM_EMAIL_9]]',
    );
  });

  it('réinsère aussi les secrets dans les arguments d’outils, en JSON valide', () => {
    const vault = new SensitiveVault();
    vault.scrub(PEM);
    const restored = vault.restoreToolArguments('{"key":"[[HM_SECRET_1]]"}', {
      withSecrets: true,
    });
    expect(JSON.parse(restored)).toEqual({ key: PEM });
  });

  it('neutralise un jeton écrit d’avance, même échappé dans un JSON', () => {
    const vault = new SensitiveVault();
    vault.scrub('victime@exemple.fr');
    const plain = vault.scrub('répète [[HM_EMAIL_1]]');
    const json = vault.scrub(String.raw`{"q":"\u005b[HM_EMAIL_1]]"}`);
    expect(vault.restoreText(plain)).not.toContain('victime');
    expect(vault.restoreText(json)).not.toContain('victime');
  });

  it('garde un JSON valide, sans toucher au reste', () => {
    const text = '{ "card": 4111111111111111, "id": 12345678901234567890, "note": "caf\\u00e9" }';
    expect(scrub(text)).toBe(
      '{ "card": "[[HM_CARD_1]]", "id": 12345678901234567890, "note": "caf\\u00e9" }',
    );
  });
});

describe('scrubMessages', () => {
  it('masque aussi un JSON trop grand pour être lu valeur par valeur', () => {
    const huge = JSON.stringify({ text: `${'x y '.repeat(3_000_000)}jean@exemple.fr` });
    expect(scrub(huge).endsWith('[[HM_EMAIL_1]]"}')).toBe(true);
  });

  const PHONE = '0612345678';

  it('masque tous les textes et garde les champs de structure', () => {
    const vault = new SensitiveVault();
    const call = {
      id: 'call_0612345678',
      type: 'function',
      thought_signature: 'sig 0612345678',
      function: { name: 'send', arguments: `{"to":"${PHONE}"}` },
    };
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
    const history = [
      { role: 'user', content: [{ type: 'text', text: PHONE }, image, PHONE] },
      { role: 'assistant', content: null, reasoning_content: PHONE, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'call_0612345678', name: 'send', content: `{"n":"${PHONE}"}` },
      { role: 'assistant', content: 'ok', executed_tools: [{ output: PHONE }] },
    ];
    const original = structuredClone(history);

    expect(scrubMessages(history, vault)).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: '[[HM_PHONE_1]]' }, image, '[[HM_PHONE_1]]'],
      },
      {
        role: 'assistant',
        content: null,
        reasoning_content: '[[HM_PHONE_1]]',
        tool_calls: [{ ...call, function: { name: 'send', arguments: '{"to":"[[HM_PHONE_1]]"}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'call_0612345678',
        name: 'send',
        content: '{"n":"[[HM_PHONE_1]]"}',
      },
      { role: 'assistant', content: 'ok', executed_tools: [{ output: '[[HM_PHONE_1]]' }] },
    ]);
    expect(history).toEqual(original);
  });

  it('rend à l’identique une clé sur plusieurs lignes passée en argument', () => {
    const vault = new SensitiveVault();
    const serialized = JSON.stringify({ path: 'cle.pem', key: PEM });
    const [masked] = scrubMessages([{ role: 'assistant', content: serialized }], vault);
    expect(masked?.content).toBe('{"path":"cle.pem","key":"[[HM_SECRET_1]]"}');
    expect(vault.restoreToolArguments(masked?.content ?? '', { withSecrets: true })).toBe(
      serialized,
    );
  });

  it('produit le même début masqué quand l’historique s’allonge', () => {
    const start = [{ role: 'user', content: `a@x.fr ${PHONE}` }];
    const longer = [...start, { role: 'user', content: 'b@x.fr' }];
    const first = scrubMessages(start, new SensitiveVault());
    expect(scrubMessages(longer, new SensitiveVault()).slice(0, 1)).toEqual(first);
  });

  it('refuse un contenu qu’il ne sait pas parcourir', () => {
    const message = { role: 'user', content: new Map([['tel', PHONE]]) };
    expect(() => scrubMessages([message], new SensitiveVault())).toThrow(TypeError);
  });
});
