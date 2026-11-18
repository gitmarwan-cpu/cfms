import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { verifyTrackedComplaintForPublic } from './complaintCommunicationService';

const ELIGIBLE_STATUSES = new Set(['resolved', 'closed']);
const MAX_COMMENT_LENGTH = 2000;

const normalizeRating = (value: unknown): number => {
  const rating = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new ApiError(422, 'التقييم يجب أن يكون بين 1 و5');
  return rating;
};

const normalizeComment = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ApiError(422, 'التعليق غير صالح');
  const comment = value.trim();
  if (comment.length > MAX_COMMENT_LENGTH) throw new ApiError(422, 'التعليق لا يتجاوز 2000 حرف');
  return comment || null;
};

const isUniqueConflict = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

export const submitPublicFeedback = async (
  organizationId: string | number | null | undefined,
  referenceCode: unknown,
  pin: unknown,
  ratingValue: unknown,
  commentValue: unknown,
) => {
  const { organizationId: parsedOrganizationId, complaintId } = await verifyTrackedComplaintForPublic(organizationId, referenceCode, pin);
  const rating = normalizeRating(ratingValue);
  const comment = normalizeComment(commentValue);
  const complaint = await prisma.complaints.findFirst({
    where: { id: complaintId, organization_id: parsedOrganizationId },
    select: { status: true },
  });
  if (!complaint || !ELIGIBLE_STATUSES.has(complaint.status)) {
    throw new ApiError(409, 'سيصبح التقييم متاحاً بعد حل الشكوى أو إغلاقها');
  }

  try {
    const feedback = await prisma.complaint_feedback.create({
      data: {
        organization_id: parsedOrganizationId,
        complaint_id: complaintId,
        rating,
        comment,
        submitted_at: new Date(),
      },
      select: { id: true, rating: true, comment: true, submitted_at: true },
    });
    return {
      id: feedback.id,
      rating: feedback.rating,
      comment: feedback.comment,
      submittedAt: feedback.submitted_at,
    };
  } catch (error) {
    if (isUniqueConflict(error)) throw new ApiError(409, 'تم إرسال التقييم لهذه الشكوى من قبل');
    throw error;
  }
};

export const getPublicFeedback = async (
  organizationId: string | number | null | undefined,
  referenceCode: unknown,
  pin: unknown,
) => {
  const { complaintId } = await verifyTrackedComplaintForPublic(organizationId, referenceCode, pin);
  const feedback = await prisma.complaint_feedback.findUnique({
    where: { complaint_id: complaintId },
    select: { id: true, rating: true, comment: true, submitted_at: true },
  });
  return feedback
    ? { id: feedback.id, rating: feedback.rating, comment: feedback.comment, submittedAt: feedback.submitted_at }
    : null;
};

export const getFeedbackForComplaint = async (organizationId: number, complaintId: number) => {
  const feedback = await prisma.complaint_feedback.findFirst({
    where: { organization_id: organizationId, complaint_id: complaintId },
    select: { id: true, rating: true, comment: true, submitted_at: true },
  });
  return feedback
    ? { id: feedback.id, rating: feedback.rating, comment: feedback.comment, submittedAt: feedback.submitted_at }
    : null;
};

export const __test = { normalizeRating, normalizeComment, ELIGIBLE_STATUSES };
