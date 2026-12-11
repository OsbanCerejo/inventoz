"use strict";
// Who may use Operating Expenses. Only the people on opexAccess, whatever their Inventoz role: an admin who isn't listed
// gets 403 like anyone else (PermissionService is deliberately not used, because it lets admins through everything).
// Until exactly one active owner is on the list, the module is closed to everyone.
// Levels: view (read everything), edit (also change expenses, budgets, categories, alerts), owner (also access and
// the records start).

const RANK = { view: 1, edit: 2, owner: 3 };
const NO_ACCESS = { error: "Operating Expenses isn't available to you.", code: "no_access" };

const createAccessGuard = ({ sequelize }) => {
  const levelOf = async (userId) => {
    const [[row]] = await sequelize.query(
      `SELECT a.level,
         (SELECT COUNT(*) FROM opexAccess o JOIN Users u ON u.id = o.userId WHERE o.level = 'owner' AND u.isActive = 1) AS owners
       FROM opexAccess a WHERE a.userId = :userId`,
      { replacements: { userId } }
    );
    if (!row || Number(row.owners) !== 1) return null;
    return row.level;
  };

  /** Express middleware: needs `req.user` (from auth). Sets req.opex = { level, canEdit, isOwner }. */
  const require = (needed = "view") => async (req, res, next) => {
    try {
      const level = req.user ? await levelOf(req.user.id) : null;
      if (!level) return res.status(403).json(NO_ACCESS);
      if (RANK[level] < RANK[needed]) {
        return res.status(403).json(
          needed === "owner"
            ? { error: "Only the owner of Operating Expenses can do this.", code: "owner_only" }
            : { error: "You can view Operating Expenses but not change it.", code: "view_only" }
        );
      }
      req.opex = { level, canEdit: RANK[level] >= RANK.edit, isOwner: level === "owner" };
      return next();
    } catch (error) {
      return next(error);
    }
  };

  return { levelOf, require };
};

module.exports = { createAccessGuard, RANK };
