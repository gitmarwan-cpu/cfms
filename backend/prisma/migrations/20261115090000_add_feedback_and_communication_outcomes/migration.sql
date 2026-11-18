-- Additive complaint lifecycle records. Apply only through the approved Prisma
-- migration process after reviewing the target database identity.
CREATE TABLE "complaint_feedback" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "complaint_id" INTEGER NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" VARCHAR(2000),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "complaint_feedback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "complaint_feedback_complaint_unique" ON "complaint_feedback"("complaint_id");
CREATE INDEX "complaint_feedback_organization_rating" ON "complaint_feedback"("organization_id", "rating");
ALTER TABLE "complaint_feedback" ADD CONSTRAINT "complaint_feedback_rating_check" CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "complaint_feedback" ADD CONSTRAINT "complaint_feedback_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "complaint_feedback" ADD CONSTRAINT "complaint_feedback_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "complaint_communication_outcomes" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "complaint_id" INTEGER NOT NULL,
    "recorded_by_user_id" INTEGER NOT NULL,
    "outcome" VARCHAR(40) NOT NULL,
    "note" VARCHAR(1000),
    "recorded_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "complaint_communication_outcomes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "complaint_communication_outcomes_timeline" ON "complaint_communication_outcomes"("organization_id", "complaint_id", "recorded_at");
CREATE INDEX "complaint_communication_outcomes_complaint_timeline" ON "complaint_communication_outcomes"("complaint_id", "recorded_at");
ALTER TABLE "complaint_communication_outcomes" ADD CONSTRAINT "complaint_communication_outcomes_type_check" CHECK ("outcome" IN ('contact_successful', 'no_answer', 'details_unavailable', 'follow_up_required', 'further_contact_requested', 'other'));
ALTER TABLE "complaint_communication_outcomes" ADD CONSTRAINT "complaint_communication_outcomes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "complaint_communication_outcomes" ADD CONSTRAINT "complaint_communication_outcomes_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "complaint_communication_outcomes" ADD CONSTRAINT "complaint_communication_outcomes_recorded_by_user_id_fkey" FOREIGN KEY ("recorded_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
