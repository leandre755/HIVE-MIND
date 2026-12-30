# Comment activer les contrôles Git sur un clone

Ce guide active les hooks de `.githooks/`, sous Linux ou Windows : `git commit` contrôle alors les
fichiers indexés, et `git push` tout le dépôt.

## Prérequis

- Git. Sous Windows, [Git for Windows](https://gitforwindows.org/), qui fournit le `bash` des hooks.
- Node.js 22 (22.13 ou plus récent), 24, ou 26 et plus. Les versions 23 et 25 sont refusées.
- [gitleaks](https://github.com/gitleaks/gitleaks/releases), dans le `PATH` ou dans `~/.local/bin`.
- Python 3 et un compilateur C++, pour le module natif `hnswlib-node`. Sous Windows : Visual Studio
  Build Tools, charge de travail « Développement Desktop en C++ ».
- Facultatif : [`uv`](https://docs.astral.sh/uv/), pour le scan Semgrep. Sans lui, l'étape est sautée.

## Étapes

### 1. Installez les dépendances

```bash
npm ci
```

### 2. Activez les hooks

```bash
git config core.hooksPath .githooks
```

Ce réglage vaut pour le clone et tous ses worktrees.

### 3. Convertissez un clone existant en LF

Sautez cette étape sur un clone neuf. Un clone extrait avec des fins de ligne CRLF les garde, et
Prettier les refuse.

Vérifiez d'abord que `git status` n'affiche aucune modification : la seconde commande écrase le
travail non commité, y compris celui des fichiers marqués `assume-unchanged` ou `skip-worktree`,
que `git status` ne montre pas.

```bash
git rm -r -q --cached .
git checkout HEAD -- .
```

Répétez dans chaque worktree dont la branche contient la règle `eol=lf` de `.gitattributes`.

## Vérifiez

Lancez le contrôle complet sans rien pousser :

```bash
git hook run pre-push
```

La dernière ligne utile est `Pre-push validé : tests + Quality Gate dépôt entier`. Sur un portable
à 2 cœurs, comptez environ 10 minutes, et jusqu'à une heure si la machine est chargée. Les tests
unitaires ont leur propre limite : 20 minutes.

Un commit qui touche un fichier protégé (`package.json`, `.githooks/pre-commit`, etc.) demande
l'accord du mainteneur, puis, dans Git Bash, `ALLOW_CONFIG_EDIT=1 git commit`.
