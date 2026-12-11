const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 10;

const ACCEPTED_TYPES: Record<string, string[]> = {
  pdf: ['application/pdf', 'application/x-pdf', 'application/octet-stream'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'],
  txt: ['text/plain', 'application/octet-stream'],
  md: ['text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream'],
  markdown: ['text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream'],
  png: ['image/png', 'application/octet-stream'],
  jpg: ['image/jpeg', 'image/jpg', 'application/octet-stream'],
  jpeg: ['image/jpeg', 'image/jpg', 'application/octet-stream'],
  webp: ['image/webp', 'application/octet-stream']
};

export function validateKnowledgeFiles(files: File[]): string[] {
  const errors: string[] = [];
  if (files.length > MAX_FILES) {
    errors.push(`Select no more than ${MAX_FILES} documents at a time.`);
  }
  for (const file of files) {
    const extension = file.name.split('.').pop()?.toLowerCase() || '';
    if (!Object.prototype.hasOwnProperty.call(ACCEPTED_TYPES, extension)) {
      errors.push(`Unsupported file type: ${file.name}. Choose PDF, DOCX, TXT, Markdown, PNG, JPG, or WEBP.`);
      continue;
    }
    if (file.size < 1) {
      errors.push(`${file.name} is empty.`);
    } else if (file.size > MAX_FILE_BYTES) {
      errors.push(`${file.name} must be 20 MB or smaller.`);
    }
    if (file.type && !ACCEPTED_TYPES[extension].includes(file.type.toLowerCase())) {
      errors.push(`The file type for ${file.name} does not match its extension.`);
    }
  }
  return errors;
}
