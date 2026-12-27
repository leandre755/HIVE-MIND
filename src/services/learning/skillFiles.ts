import { join } from 'node:path';
import { resolveSkillRoots } from '../../config/workspacePaths.js';
import { safeReaddir, safeReadFile } from '../../utils/safeFs.js';

const SKILL_FILE_NAMES = ['SKILL.md', 'skill.md'];
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---/;

export interface SkillFile {
  readonly directoryName: string;
  readonly frontmatter: string;
  /** Chemin absolu en `/` : l'agent travaille hors du dossier des skills. */
  readonly path: string;
}

async function listDirectoryNames(root: string): Promise<string[]> {
  try {
    const entries = (await safeReaddir(root, { withFileTypes: true })) as import('fs').Dirent[];
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    // Racine facultative : l'utilisateur n'a pas forcément de skills personnelles
    return [];
  }
}

async function readSkillFile(root: string, directoryName: string): Promise<SkillFile | undefined> {
  for (const fileName of SKILL_FILE_NAMES) {
    const filePath = join(root, directoryName, fileName);
    try {
      const frontmatter = (await safeReadFile(filePath)).match(FRONTMATTER_PATTERN)?.at(1);
      if (!frontmatter) return undefined;
      return {
        directoryName,
        frontmatter: frontmatter.trim(),
        path: filePath.replaceAll('\\', '/'),
      };
    } catch {
      // Nom de fichier absent : essayer la variante suivante
    }
  }
  return undefined;
}

/** Fusionne les skills livrées et celles de l'utilisateur, qui l'emportent à nom égal. */
export async function readSkillFiles(category = ''): Promise<SkillFile[]> {
  const skills = new Map<string, SkillFile>();
  for (const skillRoot of resolveSkillRoots()) {
    const root = join(skillRoot, category);
    for (const directoryName of await listDirectoryNames(root)) {
      const skill = await readSkillFile(root, directoryName);
      if (skill) skills.set(directoryName, skill);
    }
  }
  return [...skills.values()];
}
