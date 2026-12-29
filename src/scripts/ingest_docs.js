import '../config/loadEnvironment.js';
import { createClient } from '@supabase/supabase-js';
import { EmbeddingsService } from '../services/ai/EmbeddingsService.js';
import { envResolver } from '../services/envResolver.js';
import { GLOBAL_CONTEXT_ID } from '../services/memory/constants.js';
import path from 'node:path';
import {
  safeExistsSync,
  safeReadFileSync,
  safeReaddirSync,
  safeMkdirSync,
} from '../utils/safeFs.js';
import { resolveConfigPath, resolveDataDir } from '../config/ConfigPathResolver.js';
import { PACKAGE_ROOT } from '../config/workspacePaths.js';

// Configuration
const CHUNK_SIZE = 1500;
function resolveDbTextDir() {
  if (process.env.HIVE_DATA_DIR?.trim()) {
    return resolveDataDir('db_text');
  }
  const userDbText = resolveDataDir('db_text');
  return safeExistsSync(userDbText) ? userDbText : path.join(PACKAGE_ROOT, 'db_text');
}

const DB_TEXT_DIR = resolveDbTextDir();

console.log("📚 Démarrage de l'ingestion de documents...");

// 1. Initialisation
async function init() {
  // Charger models config
  const modelsConfigPath = resolveConfigPath('models_config.json');
  let modelsConfig = {};
  if (safeExistsSync(modelsConfigPath)) {
    modelsConfig = JSON.parse(safeReadFileSync(modelsConfigPath));
  }
  const embeddingConfig = modelsConfig.reglages_generaux?.embeddings?.primary || {};

  // Supabase
  const sbUrl = process.env.SUPABASE_URL;
  const sbKey =
    process.env.SUPABASE_SERVICE_KEY ||
    process.env.SUPABASE_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!sbUrl || !sbKey) {
    console.error('❌ Credentials Supabase manquants : renseignez SUPABASE_URL et SUPABASE_KEY.');
    process.exit(1);
  }

  const supabase = createClient(sbUrl, sbKey);

  // Embeddings
  const embeddings = new EmbeddingsService({
    geminiKey: envResolver.resolveProviderKey('gemini') ?? process.env.GEMINI_API_KEY,
    openaiKey: envResolver.resolveProviderKey('openai') ?? process.env.OPENAI_API_KEY,
    model: embeddingConfig.model,
    dimensions: embeddingConfig.dimensions,
  });

  return { supabase, embeddings };
}

// 2. Traitement fichier
function splitByChunks(text, chunkSize) {
  const chunks = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.substring(i, i + chunkSize));
  }
  return chunks;
}

// 3. Main
async function run() {
  const { supabase, embeddings } = await init();

  // Vérifier dossier
  if (!safeExistsSync(DB_TEXT_DIR)) {
    safeMkdirSync(DB_TEXT_DIR, { recursive: true });
    console.log(`📁 Dossier créé: ${DB_TEXT_DIR}`);
    console.log('⚠️ Veuillez y déposer vos fichiers .txt et relancer le script.');
    process.exit(0);
  }

  const files = safeReaddirSync(DB_TEXT_DIR).filter((f) => f.endsWith('.txt'));

  if (files.length === 0) {
    console.log('⚠️ Aucun fichier .txt trouvé dans db_text/');
    process.exit(0);
  }

  // Nettoyage préalable (Optionnel, ici on le fait pour éviter les doublons brutaux)
  console.log('🧹 Nettoyage de la base de connaissances actuelle (contexte global)...');
  const { error: delError } = await supabase
    .from('memories')
    .delete()
    .eq('context_id', GLOBAL_CONTEXT_ID)
    .eq('role', 'system'); // Sécurité pour ne pas supprimer d'autres trucs si on utilise global pour autre chose

  if (delError) console.error('Erreur nettoyage:', delError);

  let totalChunks = 0;

  for (const file of files) {
    console.log(`\n📄 Traitement de: ${file}`);
    const content = safeReadFileSync(path.join(DB_TEXT_DIR, file));

    const chunks = splitByChunks(content, CHUNK_SIZE);
    console.log(`   -> Découpé en ${chunks.length} segments.`);

    for (let i = 0; i < chunks.length; i++) {
      const chunkAt = chunks.at(i);
      const chunkContent = `[Source: ${file} (Part ${i + 1}/${chunks.length})]\n${chunkAt}`;

      // Génération Embedding
      // Utiliser taskType 'RETRIEVAL_DOCUMENT' pour Gemini
      const vector = await embeddings.embed(chunkContent, 'RETRIEVAL_DOCUMENT');

      if (vector) {
        // Insertion
        const { error } = await supabase.from('memories').insert({
          context_id: GLOBAL_CONTEXT_ID,
          content: chunkContent,
          role: 'system', // Considéré comme une instruction/connaissance système
          embedding: vector,
        });

        if (error) {
          console.error('   ❌ Erreur insertion chunk %d:', i, error.message);
        } else {
          process.stdout.write('.');
          totalChunks++;
        }
      } else {
        console.error(`   ❌ Echec embedding chunk ${i}`);
      }

      // Petite pause pour rate limit
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  console.log(`\n\n✅ Terminé ! ${totalChunks} segments ingérés dans la mémoire globale.`);
}

run().catch(console.error);
