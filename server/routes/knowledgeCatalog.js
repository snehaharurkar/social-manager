const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { logger } = require('../services/logger');
const catalog = require('../services/knowledge/courseCatalog');

// Course categories, catalog courses, document category tags and Knowledge Hub links.
// Mounted at /api/knowledge-catalog.
const router = express.Router();
router.use(requireAuth);

function wrap(operation, handler) {
  return async (req, res) => {
    try {
      const result = await handler(req, req.user.workspaceId);
      return res.json({ success: true, ...result });
    } catch (error) {
      const status = Number.isInteger(error?.statusCode)
        ? error.statusCode
        : error?.code === '23503' ? 409 : 500;
      const known = Boolean(error?.statusCode);
      (status >= 500 ? logger.error : logger.warn)(`knowledge_catalog_${operation}_failed`, {
        workspaceId: req.user?.workspaceId || null,
        errorCode: /^[A-Z0-9_]{1,48}$/.test(String(error?.code || '')) ? error.code : 'REQUEST_FAILED'
      });
      return res.status(status).json({
        success: false,
        error: known
          ? error.message
          : status === 409
            ? 'This item is still in use by other records.'
            : 'The course catalog request could not be completed.',
        code: error?.code || 'KNOWLEDGE_CATALOG_REQUEST_FAILED'
      });
    }
  };
}

// Full catalog in one call for the Knowledge Hub screen.
router.get('/', wrap('read', async (_req, ws) => {
  const [categories, courses, links, sourceCategories] = await Promise.all([
    catalog.listCategories(ws),
    catalog.listCourses(ws),
    catalog.listLinks(ws),
    catalog.listSourceCategories(ws)
  ]);
  return { categories, courses, links, sourceCategories };
}));

router.post('/categories/defaults', wrap('defaults', async (_req, ws) => {
  const result = await catalog.ensureDefaultCategories(ws);
  return { ...result, categories: await catalog.listCategories(ws) };
}));
router.post('/categories', wrap('category_create', async (req, ws) => ({ category: await catalog.createCategory(ws, req.body || {}) })));
router.patch('/categories/:id', wrap('category_update', async (req, ws) => ({ category: await catalog.updateCategory(ws, req.params.id, req.body || {}) })));
router.delete('/categories/:id', wrap('category_delete', async (req, ws) => catalog.deleteCategory(ws, req.params.id)));

router.post('/courses', wrap('course_create', async (req, ws) => ({ course: await catalog.createCourse(ws, req.body || {}) })));
router.patch('/courses/:id', wrap('course_update', async (req, ws) => ({ course: await catalog.updateCourse(ws, req.params.id, req.body || {}) })));
router.delete('/courses/:id', wrap('course_delete', async (req, ws) => catalog.deleteCourse(ws, req.params.id)));
router.post('/import-site-courses', wrap('site_import', async (_req, ws) => catalog.importSiteCourses(ws)));

// Tag documents with a category (categoryId null removes the tag; the documents stay).
router.post('/document-categories', wrap('document_categories', async (req, ws) => (
  catalog.setSourceCategories(ws, req.body?.sourceIds, req.body?.categoryId || null)
)));
router.post('/document-categories/auto', wrap('document_categories_auto', async (_req, ws) => catalog.autoTagUntaggedSources(ws)));

router.post('/links', wrap('link_create', async (req, ws) => ({ link: await catalog.createLink(ws, req.body || {}) })));
router.patch('/links/:id', wrap('link_update', async (req, ws) => ({ link: await catalog.updateLink(ws, req.params.id, req.body || {}) })));
router.delete('/links/:id', wrap('link_delete', async (req, ws) => catalog.deleteLink(ws, req.params.id)));
// Preview which links an agent would pick for a sample question.
router.post('/links/preview', wrap('link_preview', async (req, ws) => ({
  links: await catalog.findRelevantLinks({
    workspaceId: ws,
    text: String(req.body?.text || '').slice(0, 2000),
    platform: ['telegram', 'comments'].includes(req.body?.platform) ? req.body.platform : 'comments'
  })
})));

module.exports = router;
