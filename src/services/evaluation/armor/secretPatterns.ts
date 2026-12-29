/**
 * Formats publics des clés, repris des règles gitleaks et de la documentation des fournisseurs.
 * Un secret masqué ne revient pas dans un texte : `(?=[\w-]{0,60}\d)` exige un chiffre, pour
 * épargner les identifiants de code comme `sk-folding-cube-animation-wrapper`.
 */
const PRIVATE_KEYS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,30}PRIVATE\sKEY(?: BLOCK)?-----[\s\S]{1,8000}?-----END [A-Z ]{0,30}PRIVATE\sKEY(?: BLOCK)?-----/g,
  // Clé sans marque de fin : les sorties d'outils sont tronquées dans l'historique.
  /-----BEGIN [A-Z ]{0,30}PRIVATE\sKEY(?: BLOCK)?-----(?=[\s\\nr]{0,8}(?:[A-Za-z0-9+/=]{24}|Proc-Type))[\w+/=\s\\:,-]*/g,
  /\bAGE-SECRET-KEY-1[A-Z0-9]{50,}/g,
];

const AI_PROVIDERS: readonly RegExp[] = [
  // OpenAI, Anthropic, OpenRouter, DeepSeek, Moonshot, Alibaba DashScope.
  /\bsk-(?=[\w-]{0,60}\d)[\w-]{20,}/g,
  // xAI, Perplexity, NVIDIA, Tavily, Voyage.
  /\b(?:xai|pplx|nvapi|tvly)-(?=[\w-]{0,60}\d)[\w-]{20,}/g,
  /\bpa-(?=[\w-]{0,60}\d)[\w-]{40,}/g,
  // Cerebras, Firecrawl, Modal.
  /\b(?:csk|fc|ak|as)-(?=[a-z]{0,60}\d)[a-z0-9]{20,}/gi,
  // Groq, Hugging Face, Replicate, Fireworks, Vercel, E2B, Upstage, ElevenLabs, Novita.
  /\b(?:gsk|hf|api_org|r8|fw|fpk|vck|vcp|e2b|up|sk)_(?=[a-z]{0,60}\d)[a-z0-9]{20,}/gi,
  /\b(?:hf|api_org)_[A-Za-z]{34}\b/g,
  // Jina, Pinecone, Together, LangSmith.
  /\b(?:jina|pcsk|tgp_v1|lsv2_pt|lsv2_sk)_(?=[\w-]{0,60}\d)[\w-]{20,}/g,
];

const CLOUD_PROVIDERS: readonly RegExp[] = [
  // Google : clé d'API, clé liée à un compte, jetons OAuth, secret client.
  /\bAIza[\w-]{30,}/g,
  /\bAQ\.A[\w-]{30,}/g,
  /\bya29\.[\w.-]{20,}/g,
  /(?<!\w)1\/\/0[\w-]{20,}/g,
  /\bGOCSPX-[\w-]{20,}/g,
  // AWS, dont Bedrock.
  /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
  /\bABSK[A-Za-z0-9+/]{100,}={0,2}/g,
  /\bbedrock-api-key-[A-Za-z0-9+/]{20,}={0,2}/g,
  // Azure, Alibaba.
  /(?<![\w~.])[\w~.]{3}\dQ~[\w~.-]{31,34}/g,
  /\bLTAI[A-Za-z0-9]{16,}/g,
  // DigitalOcean, Databricks, Heroku, PlanetScale, Supabase, Fly.io, Cloudflare.
  /\bdo[opr]_v1_[a-f0-9]{64}/gi,
  /\bdapi[a-f0-9]{32}(?:-\d)?/g,
  /\bHRKU-AA[\w-]{50,}/g,
  /\bpscale_(?:tkn|oauth|pw)_[\w=.-]{30,}/gi,
  /\b(?:sb_secret|sbp)_[\w-]{20,}/g,
  /\bf(?:o1|m1[ar]|m2)_[\w+/=-]{40,}/g,
  /\bv1\.0-[a-f0-9]{24}-[a-f0-9]{146}/g,
  /\b4b1d[A-Za-z0-9]{38}\b/g,
  // HashiCorp, Doppler, Dynatrace, Pulumi, 1Password, OpenShift.
  /\bhv[bs]\.[\w-]{80,}/g,
  /\bs\.(?=[a-z]{0,24}\d)[a-z0-9]{24}\b/gi,
  /\b[a-z0-9]{14}\.atlasv1\.[\w=-]{60,}/gi,
  /\bdp\.pt\.[a-z0-9]{40,}/gi,
  /\bdt0c01\.[a-z0-9]{24}\.[a-z0-9]{64}/gi,
  /\bpul-[a-f0-9]{40}/g,
  /\bA3-[A-Z0-9]{6}-[A-Z0-9-]{25,}/g,
  /\bops_eyJ[A-Za-z0-9+/]{100,}={0,3}/g,
  /\bsha256~[\w-]{43}/g,
];

const DEVELOPER_TOOLS: readonly RegExp[] = [
  // GitHub, GitLab.
  /\bgh[oprsu]_\w{30,}/g,
  /\bgithub_pat_\w{30,}/g,
  /\bgl(?:pat|dt|rt|cbt|ptt|ft|soat|agent|oas|imt|ffct)-[\w.-]{20,}/g,
  /\bGR1348941[\w-]{20,}/g,
  // npm, PyPI, RubyGems, Clojars, Artifactory.
  /\bnpm_[a-z0-9]{36}/gi,
  /\bpypi-[\w-]{50,}/g,
  /\brubygems_[a-f0-9]{48}/g,
  /\bCLOJARS_[a-z0-9]{60}/gi,
  /\b(?:AKCp[A-Za-z0-9]{69}|cmVmd[A-Za-z0-9]{59})\b/g,
  // Grafana, Sentry, Postman, Linear, Notion, Figma, Atlassian, Airtable.
  /\b(?:glc_[a-z0-9+/]{32,}={0,3}|glsa_\w{41,})/gi,
  /\beyJrIjoi[a-z0-9]{70,}={0,3}/gi,
  /\bsntr(?:ys_eyJ[\w+/=]{40,}|yu_[a-f0-9]{64})/g,
  /\bPMAK-[a-f0-9]{24}-[a-f0-9]{34}/gi,
  /\blin_api_[a-z0-9]{40}/gi,
  /\b(?:ntn_|secret_)(?=[a-z]{0,40}\d)[a-z0-9]{40,}/gi,
  /\bfigd_[\w-]{40,}/g,
  /\bATATT3[\w=-]{100,}/g,
  /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{64}/g,
  // Harness, Prefect, ReadMe, Sourcegraph, SettleMint, Infracost, Octopus, Scalingo.
  /\b[ps]at\.[\w-]{22}\.[A-Za-z0-9]{24}\.[A-Za-z0-9]{20}/g,
  /\bpnu_[A-Za-z0-9]{36}/g,
  /\brdme_[a-z0-9]{70}/g,
  /\bsgp_(?:[a-f0-9]{16}_|local_|)[a-f0-9]{40}/gi,
  /\bsm_[aps]at_[A-Za-z0-9]{16}/g,
  // Dropbox, Mapbox, Yandex, New Relic, clés de signature Mailgun.
  /\bsl\.[\w=-]{30,}/g,
  /\b[ps]k\.(?=[a-z]{0,60}\d)[a-z0-9]{40,}[\w.-]*/gi,
  /\bt1\.[\w=.-]{40,}/g,
  /\bNR(?:AK|II|JS|RA)-(?=[\w-]{0,60}\d)[\w-]{19,}/g,
  /\b[a-f0-9]{32}-[a-f0-9]{8}-[a-f0-9]{8}\b/g,
  /\bico-[A-Za-z0-9]{32}/g,
  /\bAPI-[A-Z0-9]{26}\b/g,
  // Authress, MaxMind, session GitLab.
  /\b(?:sc|ext|scauth|authress)_[a-z0-9]{5,30}\.[a-z0-9]{4,6}\.acc[_-][\w.+/=-]{40,}/gi,
  /\b[A-Za-z0-9]{6}_[A-Za-z0-9]{29}_mmk\b/g,
  /(?<=_gitlab_session=)[a-z0-9]{32}/g,
  /\btk-us-[\w-]{48}/g,
];

const MESSAGING_AND_PAYMENT: readonly RegExp[] = [
  // Slack, Telegram, Discord, Teams.
  /\bxox[abeoprs][.-][\w.-]{8,}/gi,
  /\bxapp-\d-[A-Z0-9]+-\d+-[a-z0-9]+/gi,
  /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/+-]{40,}/g,
  /\bdiscord(?:app)?\.com\/api\/webhooks\/\d{17,20}\/[\w-]{60,}/g,
  /\b[a-z0-9]{1,60}\.webhook\.office\.com\/webhookb2\/[\w@/-]{60,}/gi,
  /\b\d{8,10}:[\w-]{35}(?![\w-])/g,
  /\b[MNO](?=[\w-]{0,27}\d)[\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/g,
  // SendGrid, Brevo, Mailgun, Twilio.
  /\bSG\.[\w=.-]{60,}/g,
  /\bxkeysib-[a-f0-9]{64}-[a-z0-9]{16}/gi,
  /\bkey-[a-f0-9]{32}\b/g,
  /\bSK[a-f0-9]{32}\b/gi,
  // Stripe, Square, Shopify, Shippo, Flutterwave, EasyPost, Duffel.
  /\b(?:[rs]k_(?:live|test|prod)|whsec)_[A-Za-z0-9]{10,}/g,
  /\b(?:EAAA|sq0atp-|sq0csp-)[\w-]{22,}/g,
  /\bshp(?:at|ca|pa|ss)_[a-f0-9]{32}/gi,
  /\bshippo_(?:live|test)_[a-f0-9]{40}/gi,
  /\bFLW(?:SECK|PUBK)(?:_TEST)?-[a-z0-9]{12,}(?:-X)?/gi,
  /\bEZ[AT]K[a-z0-9]{54}\b/gi,
  /\bduffel_(?:test|live)_[\w=-]{43}/gi,
  // Facebook, Adobe, Frame.io.
  /\bEAA[A-Z][a-z0-9]{90,}/gi,
  /\b\d{15,16}[|%][\w-]{27,40}/g,
  /\bp8e-[a-z0-9]{32}/gi,
  /\bfio-u-[\w=-]{64}/gi,
];

/** Clés sans préfixe (Mistral, Cohere, SerpApi, secret AWS…) : seul le nom qui précède les trahit. */
const NAMED_SECRETS: readonly RegExp[] = [
  /(?<=(?:api|account|access)[_-]?key[\w"'\s]{0,4}[:=]["'\s]{0,3})(?=[a-z_-]{0,60}\d)[\w+/~=-]{12,}/gi,
  /(?<=(?:private|secret|auth)[_-]?key[\w"'\s]{0,4}[:=]["'\s]{0,3})(?=[a-z_-]{0,60}\d)[\w+/~=-]{12,}/gi,
  /(?<=(?:signing|license|encryption)[_-]?key[\w"'\s]{0,4}[:=]["'\s]{0,3})(?=[a-z_-]{0,60}\d)[\w+/~=-]{12,}/gi,
  /(?<=(?:secret|token|password|passwd)[\w"'\s]{0,4}[:=]["'\s]{0,3})(?=[a-z_-]{0,60}\d)[\w+/~=-]{12,}/gi,
  /(?<=[A-Z0-9]_KEY[\w"'\s]{0,4}[:=]["'\s]{0,3})(?=[A-Za-z_-]{0,60}\d)[\w+/~=-]{12,}/g,
  /(?<=\b(?:bearer|basic) )(?=[a-z_-]{0,60}\d)[\w+/~=.-]{16,}/gi,
];

/** JWT signés ou non, JWE à cinq segments, et leur version réencodée en base64. */
const WEB_TOKENS: readonly RegExp[] = [
  /\bey[\w-]{10,2000}\.ey[\w-]{10,8000}\.[\w-]*/g,
  /\bey[\w-]{10,2000}\.[\w-]{0,2000}\.[\w-]{10,8000}\.[\w-]{10,}\.[\w-]{10,}/g,
  /\bZXlK[\w+/=-]{40,}/g,
];

/** `postgres://compte:motdepasse@hôte` : seul le mot de passe est masqué. */
const URL_PASSWORD = /(?<=:\/\/[^\s:@/]{0,60}:)[^\s:@/]{3,200}(?=@)/g;

export const SECRET_PATTERNS: readonly RegExp[] = [
  ...PRIVATE_KEYS,
  ...AI_PROVIDERS,
  ...CLOUD_PROVIDERS,
  ...DEVELOPER_TOOLS,
  ...MESSAGING_AND_PAYMENT,
  ...WEB_TOKENS,
  URL_PASSWORD,
  ...NAMED_SECRETS,
];
