import mongoose from 'mongoose';
import { Lead } from '../models/Lead.js';
import { Activity } from '../models/Activity.js';
import { Quote } from '../models/Quote.js';
import { PipelineStage } from '../models/PipelineStage.js';
import { User } from '../models/User.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const ObjectId = mongoose.Types.ObjectId;

export const funnel = asyncHandler(async (req, res) => {
  const stages = await PipelineStage.find({ isActive: true }).sort({ order: 1 }).lean();

  const counts = await Lead.aggregate([
    { $match: { isArchived: false } },
    { $group: { _id: '$stage', count: { $sum: 1 }, value: { $sum: '$estimatedValue' } } },
  ]);
  const byStage = Object.fromEntries(counts.map((c) => [String(c._id), c]));

  const data = stages.map((s) => ({
    stage: s._id,
    name: s.name,
    color: s.color,
    order: s.order,
    count: byStage[String(s._id)]?.count || 0,
    value: byStage[String(s._id)]?.value || 0,
    probability: s.probability,
  }));
  res.json({ data });
});

export const leaderboard = asyncHandler(async (req, res) => {
  const period = parseInt(req.query.period || '30', 10);
  const since = new Date(Date.now() - period * 24 * 60 * 60 * 1000);

  const bdas = await User.find({ role: 'bda', isActive: true }).lean();

  const wonStage = await PipelineStage.findOne({ name: 'Won' }).lean();
  const wonStageId = wonStage?._id;

  const data = await Promise.all(
    bdas.map(async (u) => {
      const [leadsOwned, activities, quotesSent, dealsWonAgg] = await Promise.all([
        Lead.countDocuments({ owner: u._id, isArchived: false }),
        Activity.countDocuments({ performedBy: u._id, occurredAt: { $gte: since } }),
        Quote.countDocuments({ createdBy: u._id, status: 'sent', sentAt: { $gte: since } }),
        wonStageId
          ? Lead.aggregate([
              {
                $match: {
                  owner: new ObjectId(String(u._id)),
                  stage: wonStageId,
                  updatedAt: { $gte: since },
                },
              },
              { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$estimatedValue' } } },
            ])
          : [],
      ]);
      const won = dealsWonAgg[0] || { count: 0, revenue: 0 };
      const total = await Lead.countDocuments({ owner: u._id, isArchived: false });
      const winRate = total > 0 ? Math.round((won.count / total) * 100) : 0;
      return {
        user: { _id: u._id, name: u.name, email: u.email, avatarUrl: u.avatarUrl },
        leadsOwned,
        activities,
        quotesSent,
        dealsWon: won.count,
        revenue: won.revenue,
        winRate,
      };
    })
  );

  const metric = req.query.metric || 'revenue';
  data.sort((a, b) => (b[metric] || 0) - (a[metric] || 0));
  res.json({ data });
});

export const scorecard = asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  if (req.user.role === 'bda' && String(req.user._id) !== String(userId)) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const wonStage = await PipelineStage.findOne({ name: 'Won' }).lean();

  const [leadsOwned, contactedLast24h, activitiesWeek, quotesMonth, dealsWonAgg] = await Promise.all([
    Lead.countDocuments({ owner: userId, isArchived: false }),
    Lead.countDocuments({ owner: userId, lastActivityAt: { $gte: yesterday } }),
    Activity.countDocuments({ performedBy: userId, occurredAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } }),
    Quote.countDocuments({ createdBy: userId, status: 'sent', sentAt: { $gte: since } }),
    wonStage
      ? Lead.aggregate([
          { $match: { owner: new ObjectId(String(userId)), stage: wonStage._id, updatedAt: { $gte: since } } },
          { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$estimatedValue' } } },
        ])
      : [],
  ]);

  const won = dealsWonAgg[0] || { count: 0, revenue: 0 };
  res.json({
    leadsOwned,
    contactedLast24h,
    activitiesWeek,
    quotesMonth,
    dealsWonMonth: won.count,
    revenue: won.revenue,
    avgDealVelocity: 18,
    winRate: leadsOwned > 0 ? Math.round((won.count / leadsOwned) * 100) : 0,
  });
});

export const heatmap = asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  if (req.user.role === 'bda' && String(req.user._id) !== String(userId)) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const data = await Activity.aggregate([
    { $match: { performedBy: new ObjectId(String(userId)), occurredAt: { $gte: since } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$occurredAt' } },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);
  res.json({ data: data.map((d) => ({ date: d._id, count: d.count })) });
});

export const forecast = asyncHandler(async (_req, res) => {
  const stages = await PipelineStage.find({ isActive: true, isTerminal: false }).lean();
  const stageMap = Object.fromEntries(stages.map((s) => [String(s._id), s]));

  const now = new Date();
  const endOfThisMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
  const endOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 2, 0, 23, 59, 59);

  const [thisMonth, nextMonth] = await Promise.all([
    Lead.aggregate([
      {
        $match: {
          isArchived: false,
          status: 'active',
          expectedCloseDate: { $gte: now, $lte: endOfThisMonth },
        },
      },
      { $group: { _id: '$stage', value: { $sum: '$estimatedValue' }, count: { $sum: 1 } } },
    ]),
    Lead.aggregate([
      {
        $match: {
          isArchived: false,
          status: 'active',
          expectedCloseDate: { $gt: endOfThisMonth, $lte: endOfNextMonth },
        },
      },
      { $group: { _id: '$stage', value: { $sum: '$estimatedValue' }, count: { $sum: 1 } } },
    ]),
  ]);

  const project = (rows) =>
    rows.map((r) => {
      const s = stageMap[String(r._id)];
      const prob = s?.probability || 0;
      return {
        stage: s?.name || 'Unknown',
        color: s?.color,
        value: r.value,
        weighted: Math.round((r.value * prob) / 100),
        count: r.count,
        probability: prob,
      };
    });

  res.json({ thisMonth: project(thisMonth), nextMonth: project(nextMonth) });
});

export const stuckDeals = asyncHandler(async (req, res) => {
  const days = parseInt(req.query.days || '14', 10);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const items = await Lead.find({
    isArchived: false,
    status: 'active',
    lastActivityAt: { $lt: cutoff },
  })
    .populate('owner', 'name avatarUrl')
    .populate('stage', 'name color')
    .sort({ estimatedValue: -1 })
    .limit(50)
    .lean();
  const data = items.map((l) => ({
    ...l,
    daysSinceActivity: Math.floor((Date.now() - new Date(l.lastActivityAt).getTime()) / (24 * 60 * 60 * 1000)),
  }));
  res.json({ data });
});

export const managerKPIs = asyncHandler(async (_req, res) => {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const wonStage = await PipelineStage.findOne({ name: 'Won' }).lean();

  const [wonAgg, allLeadsCount, activities] = await Promise.all([
    wonStage
      ? Lead.aggregate([
          { $match: { stage: wonStage._id, updatedAt: { $gte: since } } },
          { $group: { _id: null, revenue: { $sum: '$estimatedValue' }, count: { $sum: 1 } } },
        ])
      : [],
    Lead.countDocuments({ isArchived: false }),
    Activity.countDocuments({ occurredAt: { $gte: since } }),
  ]);
  const won = wonAgg[0] || { revenue: 0, count: 0 };
  const winRate = allLeadsCount > 0 ? Math.round((won.count / allLeadsCount) * 100) : 0;

  res.json({
    revenueThisMonth: won.revenue,
    dealsWon: won.count,
    activeLeads: allLeadsCount,
    avgCycleDays: 22,
    winRate,
    activitiesThisMonth: activities,
  });
});

export const activityFeed = asyncHandler(async (_req, res) => {
  const items = await Activity.find()
    .populate('performedBy', 'name avatarUrl')
    .populate('lead', 'companyName')
    .sort({ occurredAt: -1 })
    .limit(20)
    .lean();
  res.json({ items });
});
