-- Read-only diagnosis of two complaints: students shown "without a plan" though they are in a circle, and students
-- shown late though they do their wird. Run on the server: sudo -u postgres psql qimam -f deploy/diagnose-plans.sql

\echo '=== 1) Active students in a circle with no plan, and why ==='
SELECT u.full_name,
       u.admission_status,
       t.name AS track,
       t.kind AS track_kind,
       t.daily_unit,
       c.name AS circle,
       CASE
         WHEN u.track_template_id IS NULL THEN 'no track on the account'
         WHEN u.admission_status <> 'ACCEPTED' THEN 'not accepted (' || u.admission_status || ')'
         WHEN t.kind = 'CORRECTION' THEN 'correction track: no plan by design'
         WHEN t.daily_unit IS NULL THEN 'track has no daily amount'
         ELSE 'should have one: opens on next app launch'
       END AS reason
FROM users u
JOIN circle_memberships m ON m.student_id = u.id AND m.left_at IS NULL
JOIN circles c ON c.id = m.circle_id
LEFT JOIN track_templates t ON t.id = u.track_template_id
LEFT JOIN student_plans p ON p.student_id = u.id
WHERE u.role = 'STUDENT' AND u.status = 'ACTIVE' AND p.id IS NULL
ORDER BY reason, c.name, u.full_name;

\echo '=== 2) Plans on a different track from the account ==='
SELECT u.full_name, pt.name AS plan_track, ut.name AS account_track
FROM student_plans p
JOIN users u ON u.id = p.student_id
JOIN track_templates pt ON pt.id = p.template_id
LEFT JOIN track_templates ut ON ut.id = u.track_template_id
WHERE u.track_template_id IS DISTINCT FROM p.template_id;

\echo '=== 3) Plans that began well before the student joined her circle (the days between count as late) ==='
SELECT u.full_name,
       p.start_on,
       m.joined_at::date AS joined_circle,
       (m.joined_at::date - p.start_on) AS days_before_circle,
       p.completed_units,
       p.credited_days
FROM student_plans p
JOIN users u ON u.id = p.student_id
JOIN circle_memberships m ON m.student_id = u.id AND m.left_at IS NULL
WHERE p.status = 'ACTIVE' AND m.joined_at::date - p.start_on > 2
ORDER BY days_before_circle DESC
LIMIT 50;

\echo '=== 4) Students stuck on today''s portion: steps done but the portion not counted ==='
SELECT u.full_name,
       t.name AS track,
       t.recitation_mode,
       c.recitation_mode AS circle_recitation,
       w.done_steps,
       w.repeat_count, w.review_count, w.listen_count,
       w.updated_at::date AS last_activity
FROM student_plans p
JOIN users u ON u.id = p.student_id
JOIN track_templates t ON t.id = p.template_id
JOIN wird_progress w ON w.plan_id = p.id AND w.unit_index = p.completed_units
LEFT JOIN circle_memberships m ON m.student_id = u.id AND m.left_at IS NULL
LEFT JOIN circles c ON c.id = m.circle_id
WHERE p.status = 'ACTIVE' AND cardinality(w.done_steps) > 0
ORDER BY w.updated_at DESC
LIMIT 50;
