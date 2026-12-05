/**
 * adapters/roo.js - Roo Code (archived upstream, still installed widely) via the shared Cline task parser.
 * Confidence: FROM DOCS. See cline.js for layout/limits; Roo records no model id in its task files.
 */
import { createTaskAdapter } from './cline.js';

export default createTaskAdapter({ id: 'roo', label: 'Roo Code', color: '#22d3ee', extension: 'rooveterinaryinc.roo-cline' });
