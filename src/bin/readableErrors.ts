/** À importer avant les modules qui gardent une référence vers la console dès leur chargement. */
import { installReadableConsole } from '../utils/readableConsole.js';

installReadableConsole();
