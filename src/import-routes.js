import multer from "multer";
import { InputError, positiveId } from "./audit.js";
import { csvError } from "./csv-import.js";
import { maxCsvBytes } from "./import-drafts.js";
import { suggestCategory } from "./import-service.js";

const path = "/settings/import";
export const isCsvUpload = (req) =>
  req.path === "/app" + path + "/upload" && req.is("multipart/form-data");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: maxCsvBytes,
    files: 1,
    fields: 1,
    parts: 3,
    fieldSize: 128,
  },
}).single("csv");

export function mountImport(
  router,
  { groups, projects, imports, checkCsrf, limit, render, ctx },
) {
  const local = (req, res) => {
    const destinations = [];
    for (const group of groups
      .list(req.user.id)
      .filter((item) => item.role === "admin")) {
      destinations.push({
        key: String(group.id),
        name: group.name,
        currency: group.currency,
      });
      for (const project of projects
        .list(group)
        .filter((item) => !item.closed_at && !item.archived_at))
        destinations.push({
          key: group.id + "/" + project.id,
          name: group.name + " / " + project.name,
          currency: group.currency,
        });
    }
    res.locals.importDestinations = destinations;
  };
  function destination(key) {
    if (typeof key !== "string" || !/^\d+(?:\/\d+)?$/.test(key))
      throw csvError("importDestinationError");
    const [group, project] = key.split("/");
    const groupId = positiveId(group),
      projectId = positiveId(project);
    if (!groupId || (project && !projectId))
      throw csvError("importDestinationError");
    return [groupId, projectId];
  }
  function page(req, res, props = {}, error = null) {
    local(req, res);
    return render(
      res.status(error?.status ?? 200),
      "csvImport",
      "importTitle",
      { ...props, error: error?.message ?? null },
    );
  }
  router.get(path, (req, res) => {
    const data = req.query.draft
      ? imports.draft(req.user.id, req.query.draft)
      : null;
    return page(req, res, { data });
  });
  router.post(
    path + "/upload",
    limit(15),
    (req, res, next) => {
      upload(req, res, (error) => {
        if (error) return page(req, res, {}, csvError());
        return checkCsrf(req, res, next);
      });
    },
    (req, res) => {
      try {
        if (!req.file || !/\.csv$/i.test(req.file.originalname))
          throw csvError();
        let content;
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(
            req.file.buffer,
          );
        } catch {
          throw csvError();
        }
        const id = imports.stage(req.user.id, req.file.originalname, content);
        return res.redirect(303, "/app" + path + "?draft=" + id);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        return page(req, res, {}, error);
      }
    },
  );
  router.post(path, limit(40), (req, res) => {
    const data = imports.draft(req.user.id, req.body.draft);
    let options;
    try {
      const [groupId, projectId] = destination(req.body.destination);
      options = imports.options(req.user.id, groupId, projectId);
      if (req.body.action === "confirm") {
        const batch = imports.apply(
          ctx(req),
          groupId,
          projectId,
          data.id,
          req.body,
        );
        return res.redirect(
          303,
          "/app/imports/history?group=" + groupId + "&batch=" + batch,
        );
      }
      const preview =
        req.body.action === "preview"
          ? imports.prepare(req.user.id, groupId, projectId, data, req.body)
          : null;
      return page(req, res, {
        data,
        options,
        preview,
        values: req.body,
        suggestCategory,
      });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return page(
        req,
        res,
        { data, options, values: req.body, suggestCategory },
        error,
      );
    }
  });
  router.post("/imports/void", limit(15), (req, res) => {
    const [groupId, projectId] = destination(req.body.group);
    const batchId = positiveId(req.body.batch);
    if (projectId || !batchId || req.body.confirm !== "yes") throw csvError();
    imports.voidBatch(ctx(req), groupId, batchId);
    return res.redirect(
      303,
      "/app/imports/history?group=" + groupId + "&batch=" + batchId,
    );
  });
  router.get("/imports/history", (req, res) => {
    const [groupId, projectId] = destination(
      req.query.group + (req.query.project ? "/" + req.query.project : ""),
    );
    const history = imports.history(req.user.id, groupId, projectId, req.query);
    res.locals.currentGroup = history.group;
    return render(res, "csvImportHistory", "importHistory", { history });
  });
}
