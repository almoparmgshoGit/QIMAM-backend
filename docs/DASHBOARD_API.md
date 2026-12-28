# واجهة لوحة التحكم

العنوان في التطوير: `http://localhost:4000/v1`. كل الطلبات والردود JSON، ما عدا رفع الملفات.

## الاتصال من اللوحة

- أرسل كل طلب من المتصفح مع `credentials: 'include'`. الجلسة في كوكيز `HttpOnly` لا يقرؤها JavaScript.
- طلبات التعديل تحتاج `Origin` من `ADMIN_ORIGINS`. المتصفح يرسله تلقائيًا. إذا جاء الطلب من خادم Next، فأرسل `Origin` وكوكيز المستخدم بنفسك.
- عند رد `401` بالكود `invalid_token`: استدعِ `POST /staff/auth/refresh` مرة واحدة ثم أعد الطلب. إذا فشل التجديد، فانتقل إلى صفحة الدخول. لا ترسل طلبي تجديد معًا، لأن إعادة استخدام التوكن تنهي الجلسة.
- التواريخ بصيغة ISO 8601. الأيام تُحسب بتوقيت الرياض.
- قيمة `null` في الأرقام تعني «لا توجد بيانات بعد»، فاعرض «—» ولا تعرض 0.
- في الإنتاج يجب أن تكون اللوحة والـ API تحت نطاق واحد، وإلا فلن تُرسل الكوكيز.

## الأخطاء

```json
{ "statusCode": 409, "code": "circle_full", "requestId": "..." }
```

اعتمد على `code` لاختيار الرسالة. أخطاء التحقق `400 validation_failed` فيها مصفوفة `errors`. طلب سجل خارج صلاحية المستخدم يعيد `404`، وليس `403`، حتى لا يكشف وجوده.

## الدخول

`POST /staff/auth/password/forgot` بالجسم `{ email }`: يرد 204 دائمًا، ويرسل رابط تعيين كلمة مرور صالحًا لساعة إذا كان الحساب موجودًا ونشطًا. الإرسال عبر `MAIL_DELIVERY` (`console` للتطوير، و`smtp` مع `SMTP_URL` و`MAIL_FROM` للإنتاج).

`POST /staff/auth/login` بالجسم `{ identifier, password }`، و`identifier` هو البريد أو رقم الجوال. النجاح يضبط كوكيز الجلسة ويرد `{ next: "done" }`، ثم اقرأ `GET /staff/auth/me` وافتح اللوحة حسب `role`.

- لا يوجد تحقق بخطوتين لأي دور، بقرار من صاحب المشروع. فشل الدخول يعيد `401 invalid_credentials` مهما كان السبب.

| المسار | الوظيفة |
|---|---|
| `POST /staff/auth/refresh` | يجدد الجلسة من الكوكي |
| `POST /staff/auth/logout` | يسجل الخروج |
| `GET /staff/auth/me` | `{ id, name, email, role, section, supervisor, circles, rank, impersonatedBy }`. `supervisor`: `{ id, name }` مشرفة المعلمة، أو `null`. `rank.fullAccess`: رتبة بصلاحيات شاملة تعمل مثل الإدارة العامة تمامًا. `section`: `WOMEN` أو `MEN`، وتتبعه صياغة اللوحة. `impersonatedBy`: `{ id, name }` للمديرة الداخلة بالحساب، أو `null` |
| `POST /staff/auth/password/set` | `{ token, password }` من رابط الإعداد |
| `POST /staff/auth/password/change` | `{ currentPassword, newPassword }` ويخرج الأجهزة الأخرى. يُرفض بـ 403 من داخل حساب فتحته المديرة |
| `POST /staff/auth/impersonate/:id` | ADMIN فقط. `{ ticket, expiresAt }`: رابط لمرة واحدة (3 دقائق) لدخول المديرة بحساب معلمة أو مشرفة نشطة دون كلمة مرورها ولا رمز تحققها |
| `POST /staff/auth/impersonate` | `{ ticket }` من النافذة الخاصة، دون كوكي. `{ token, expiresAt }`. الكود: `invalid_ticket` |

**الدخول بالحساب:** لا يستطيع الموقع فتح نافذة خاصة، فتنسخ المديرة الرابط `/impersonate#ticket=…` وتلصقه في نافذة خاصة تفتحها بنفسها. التذكرة بعد `#` فلا تصل إلى أي خادم، وتُستعمل مرة واحدة (محفوظة في ذاكرة الخادم، فتحتاج مخزنًا مشتركًا إن تعددت النسخ). يُرسل `token` في ترويسة `Authorization: Bearer` مع `credentials: "omit"`، لا في كوكي، فيبقى في نافذته وحدها (`sessionStorage`) ولا يمس جلسة المديرة. مدته ساعة دون تجديد، وينتهي فورًا إذا خرجت المديرة من جلستها أو أُوقف أحد الحسابين. يُسجَّل `staff.impersonate`، وكل ما يُسجَّل في السجل من داخل الحساب يحمل `impersonatedBy` في `metadata`. الأكواد: `not_found` (ليس معلمة أو مشرفة) و`account_suspended`.

كلمة المرور من 12 حرفًا على الأقل. الأكواد: `weak_password` و`leaked_password` و`invalid_setup_token` و`invalid_current_password`.

**لا يوجد «نسيت كلمة المرور» ذاتيًا بعد**، لأن قناة الإرسال لم تُحدد. البديل: المديرة تعيد التعيين وتعطي الموظفة رابطًا جديدًا.

**أول مديرة:** `npm run admin:create -- name@example.com "الاسم الكامل"` من مجلد `backend`.

## كيف تُحسب الخطة

- **تبدأ** خطة الطالبة عند تسجيلها، وتُبنى من قالب مسارها. والحلقة تضيف المعلمة والمتابعة والبوابة.
- **الوحدة** هي مقدار اليوم: نصف وجه، أو وجه، أو سورة، والمحرك يقسم السور حسب صفحات مصحف التطبيق.
- **الجدول:** أيام الورد تتقدم وحدة وحدة، وبعد كل سورة أيام التثبيت، وبقية الأسبوع مراجعة.
- **الإنجاز** يُسجل عند ضغط الطالبة «أتممت»، أو عندما تسجل المعلمة تسميعًا بحالة `MASTERED` يغطي الوحدة التالية.
- **التأخر** هو الوحدات المستحقة في الأيام المنتهية ولم تُنجز. ورد اليوم لا يُعد تأخرًا قبل انتهاء اليوم، وانتظار البوابة لا يُحتسب.
- **`commitment`** هو المنجز من المستحق، و`progress` هو المنجز من المسار كله.

حالة الطالبة `status`: `no_plan` أو `regular` أو `late` أو `awaiting_gate` أو `completed`. تخص الخطة وحدها، و`behindUnits` عدد المقاطع التي فات موعدها. أما الحضور ففي `attendanceStatus` من سجل آخر 7 أيام: `regular` أو `intermittent` (غيابان، أو غياب لا يقابله حضور أكثر) أو `repeated` (3 غيابات فأكثر) أو `no_record`، ولا تُحسب الأعذار.

## لكل حسابات اللوحة

| المسار | الوظيفة |
|---|---|
| `GET /staff/notifications` | `{ unread, items }`، وفي كل عنصر `opens`: `tasks` أو `approvals` أو `null` |
| `POST /staff/notifications/read-all` و`POST /staff/notifications/:id/read` | تحديدها كمقروءة |

## اختبار القبول: `/admissions` (SUPERVISOR وADMIN)

| المسار | الوظيفة |
|---|---|
| `GET /admissions` | `{ scheduling, applicants }`: الطالبات بانتظار الاختبار ومن لم يُقبلن، مع رقم الجوال، و`test` المفتوح لكل منهن (المعلمة والموعد والحالة) أو `null` |
| `GET /admissions/teachers` | المعلمات اللاتي يُسند إليهن الاختبار: معلمات نطاق المشرفة، وكل المعلمات النشطات للإدارة |
| `PUT /admissions/:id/test` | `{ teacherId, scheduledAt }` يُسند الاختبار أو يعدّله. `scheduledAt` يكون `null` ليبقى الموعد مفتوحًا، ويُرفض بـ `409 student_picks_time` إن كانت الإعدادات `STUDENT`، و`409 test_in_progress` أثناء الاختبار |
| `POST /admissions/:id/decision` | `{ accepted, score, note }`. القبول يبدأ الخطة ويصل الطالبة تنبيه. القرار يُنهي الاختبار المفتوح أو يلغيه |

يضبطه `PUT /admin/settings/admission` بالجسم `{ required, scheduling }`، و`scheduling` واحد من: `SUPERVISOR` (المشرفة تحدد الموعد عند الإسناد)، `STUDENT` (الطالبة تحجز من مواعيد المعلمة)، `BOTH` (للمشرفة أن تحدده، وإن تركته تحجز الطالبة). والطالبة غير المقبولة لا خطة لها. ومن لم تُختبر بعد (`PENDING`) تظهر في التوزيع وفي «بانتظار الإسناد» بعلامة `admissionPending`، وإسنادها إلى حلقة يقبلها دون اختبار (`admission.waive` في السجل) ويغلق اختباراتها المفتوحة ويبدأ خطتها.

### المعلمة المختبِرة: `/teacher/admission` (TEACHER فقط)

غرفة صوتية مستقلة عن جلسات التسميع، بالآلية نفسها (WebRTC بلا تسجيل).

| المسار | الوظيفة |
|---|---|
| `GET /teacher/admission/tests` | اختباراتها المفتوحة، وما انتهى منها بلا نتيجة بعد |
| `POST /teacher/admission/tests/:id/start` | يبدأ الاختبار ويصل الطالبة تنبيه بالدخول |
| `POST /teacher/admission/tests/:id/voice-ticket` | تذكرة دخول الغرفة لمرة واحدة، بعد البدء فقط |
| `POST /teacher/admission/tests/:id/end` | ينهي الاختبار دون نتيجة |
| `POST /teacher/admission/tests/:id/decision` | `{ accepted, score, note }` أثناء الاختبار أو بعده، كقرار المشرفة |
| `GET`/`POST /teacher/admission/slots`، `DELETE /teacher/admission/slots/:id` | مواعيدها المتاحة للحجز `{ startsAt }`. الموعد المحجوز لا يُحذف (`409 slot_booked`) |

### الطالبة: `/me/admission`

| المسار | الوظيفة |
|---|---|
| `GET /me/admission` | `{ test, canBook, slots }` |
| `POST /me/admission/book` | `{ slotId }`. الموعد لا يذهب لطالبتين (`409 slot_taken`) |
| `POST /me/admission/tests/:id/voice-ticket` | تذكرة دخول غرفة الاختبار بعد أن تبدأه المعلمة |

## الدعم الفني

محادثات تفتحها الطالبة من التطبيق، أو المعلمة والمشرفة من اللوحة، مع فريق الدعم: كل مدير، وكل موظف تمنحه رتبته `support.manage`. أي عضو في الفريق يقرأ ويرد، والرد الأول يُسند المحادثة إليه إن لم تكن مسندة. رسالة جديدة على محادثة مغلقة تفتحها من جديد. صاحبة المحادثة لا ترى اسم من رد عليها، بل «الدعم الفني». لكل صاحبة 5 محادثات مفتوحة على الأكثر (`409 too_many_open_tickets`).

### صاحبة المحادثة: `/me/support` (الطالبة) و`/staff/support` (TEACHER وSUPERVISOR)

المسارات نفسها في الاثنين:

| المسار | الوظيفة |
|---|---|
| `GET …/tickets` | `?page&limit&status=OPEN\|CLOSED` ← `{ total, unread, items }` |
| `GET …/unread` | `{ unread }`: عدد محادثاتها التي فيها رد لم تقرأه |
| `POST …/tickets` | `{ subject, category: TECHNICAL\|ACCOUNT\|PROGRAM\|OTHER, body }` ← `{ ticket, messages }` |
| `GET …/tickets/:id` | `?before=<messageId>&limit` ← `{ ticket, messages, hasMore }`، الرسائل من الأقدم للأحدث |
| `POST …/tickets/:id/messages` | `{ body }` حتى 4000 حرف |
| `POST …/tickets/:id/read` | تصفير غير المقروء |
| `POST …/tickets/:id/close` | إغلاقها |
| `POST …/socket-ticket` | تذكرة لمرة واحدة لمقبس التحديث الحي |

### فريق الدعم: `/admin/support` (ADMIN، والموظف بصلاحية `support.manage`)

| المسار | الوظيفة |
|---|---|
| `GET /admin/support/tickets` | `?page&limit&status&assigned=me\|none&category&requesterRole&unread=true\|false&q` ← `{ total, items }` مع صاحبة المحادثة والمسنَدة إليه |
| `GET /admin/support/summary` | `{ open, unread, unassigned, mine }` |
| `GET /admin/support/assignees` | من يجوز الإسناد إليه |
| `GET /admin/support/tickets/:id` | كما عند صاحبتها، ومع اسم كاتب كل رد |
| `POST /admin/support/tickets/:id/messages` | الرد. أول رد لم تقرأه صاحبتها يصلها تنبيهًا (ودفعًا للطالبة) |
| `POST /admin/support/tickets/:id/read` | تصفير غير المقروء عند الفريق كله |
| `PATCH /admin/support/tickets/:id` | `{ status?, assigneeId? }`. الإسناد لغير فريق الدعم `422 invalid_assignee`، ويُسجل في سجل التعديلات |
| `POST /admin/support/socket-ticket` | تذكرة المقبس |

### التحديث الحي: `ws(s)://…/v1/support`

يرسل العميل `{ "type": "join", "ticket": "…" }` خلال 10 ثوانٍ، فيصله `{ type: "ready" }`، ثم `{ type: "message", ticketId, message }` و`{ type: "ticket", ticket }` بصيغة جهته. المقبس للإعلام فقط، والإرسال عبر HTTP.

وتنبيه الدعم في قائمة التنبيهات (للطالبة وللوحة) يحمل `opens: "support"` و`ticketId`، وكذلك بيانات الإشعار المدفوع، فيفتح المحادثة نفسها مباشرة. ومن عُلّق حسابه أو سُحبت صلاحيته يُقطع اتصاله خلال دقيقة.

## الاختبار المرحلي المباشر: `/stage-exams` (SUPERVISOR وADMIN)

حين تُتم الطالبة سُبعًا من القرآن يفتح البرنامج اختبارًا مباشرًا لها وحدها، ويصل التنبيه للمعلمة المختبِرة (معلمة الحلقة افتراضيًا) ولمشرفات النطاق وللطالبة. والنتيجة تُحفظ صفًّا في `StageExam` كما كانت، فتبقى التقارير على حالها. الرسوب يفتح إعادة للسُّبع نفسه مع المختبِرة نفسها.

| المسار | الوظيفة |
|---|---|
| `GET /stage-exams?state=OPEN|CLOSED` | `{ scheduling, division, items }`: المفتوحة (بلا موعد أولًا) أو المنتهية والملغاة. كل عنصر فيه `stage` و`label` و`status` و`scheduledAt` و`retake` و`examiner` و`result` و`circle` و`student` |
| `GET /stage-exams/examiners` | المعلمات اللاتي يُسند إليهن الاختبار: معلمات نطاق المشرفة، وكل المعلمات النشطات للإدارة |
| `GET /stage-exams/:id` | ورقة التقييم كما تراها المختبِرة، للاطلاع |
| `PUT /stage-exams/:id/arrangement` | `{ examinerId, scheduledAt }` تختار المختبِرة (معلمة الحلقة أو غيرها من القسم نفسه) وتحدد الموعد أو تتركه `null`. للمشرفة ذلك في كل الإعدادات. `409 exam_in_progress` أثناء الاختبار، و`409 section_mismatch` |
| `POST /stage-exams/:id/cancel` | يلغي اختبارًا لم يبدأ ويحرر موعده المحجوز |

يضبطه `PUT /admin/settings/stage-exam` بالجسم `{ division, scheduling, deductions, minSurahs, passScore }`:
- `division`: `SURAHS` (الأسباع بالسور «فمي بشوق»: الفاتحة، المائدة، يونس، الإسراء، الشعراء، الصافات، ق) أو `PAGES` (سبعة أجزاء من نحو 86 صفحة تبدأ بالصفحات 1، 87، 173، 259، 346، 432، 518).
- `scheduling`: `TEACHER` (المختبِرة تحدد الموعد)، `SUPERVISOR` (المشرفة تحدده)، `STUDENT` (الطالبة تحجز من مواعيد المختبِرة المتاحة).
- `deductions`: `{ HIFZ, PROMPT, HESITATION, TAJWEED }` قيمة خصم كل خطأ من 10 (افتراضيًا 1 و0.5 و0.25 و0.25).
- `minSurahs`: أقل عدد من السور قبل اعتماد النتيجة (افتراضيًا 3). و`passScore` درجة النجاح من 10 (افتراضيًا 7).

وكل مسار يضبطه `PATCH /admin/gate-rules/tracks/:id/stage-exam` بالجسم `{ mode }`: `OFF` (بلا اختبار)، `REQUIRED` (الاختبار مطلوب ولا يوقف الحفظ، وهو الافتراضي)، `BLOCKING` (يتوقف الحفظ الجديد حتى الاجتياز، فيُرفض إتمام الورد بـ `409 stage_exam_pending`). والمسار المحدود بأجزاء أو سور يُتم السُّبع عند آخر وحدة له فيه.

### المختبِرة: `/teacher/stage-exam-sessions` (TEACHER فقط)

| المسار | الوظيفة |
|---|---|
| `GET /teacher/stage-exam-sessions` | `{ scheduling, canSchedule, items }`: اختباراتها المفتوحة، وما انتهى منها بلا نتيجة |
| `PATCH /teacher/stage-exam-sessions/:id/schedule` | `{ scheduledAt }` حين تكون الإعدادات `TEACHER` فقط |
| `POST /teacher/stage-exam-sessions/:id/start` | يبدأ الاختبار ويصل الطالبة تنبيه بالدخول |
| `POST /teacher/stage-exam-sessions/:id/voice-ticket` | تذكرة دخول الغرفة لمرة واحدة، بعد البدء فقط |
| `POST /teacher/stage-exam-sessions/:id/end` | ينهي الاختبار دون نتيجة |
| `GET /teacher/stage-exam-sessions/:id` | ورقة التقييم: `{ rules, surahs, editable, items, running }`، و`surahs` سور السُّبع المختبَر. لكل سورة `counts` الأخطاء بأنواعها و`score` من 10 و`marks` |
| `POST /teacher/stage-exam-sessions/:id/items` | `{ surah, fromAyah, toAyah }` سورة سمّعتها الطالبة. يُرفض ما ليس من السُّبع المختبَر (`409 outside_seventh`) |
| `DELETE /teacher/stage-exam-sessions/:id/items/:itemId` | يحذف سورة |
| `POST /teacher/stage-exam-sessions/:id/items/:itemId/marks` | `{ kind, note }` خطأ واحد: `HIFZ` (خطأ حفظ)، `PROMPT` (تنبيه)، `HESITATION` (تردد)، `TAJWEED` (خطأ تجويد) |
| `DELETE /teacher/stage-exam-sessions/:id/marks/:markId` | يتراجع عن خطأ |
| `POST /teacher/stage-exam-sessions/:id/result` | `{ note }` يعتمد النتيجة المحسوبة، ولا تُدخل الدرجة يدويًا. `409 too_few_surahs` إن قلّت السور عن الحد الأدنى. الرسوب يفتح إعادة |

التسجيل والحذف أثناء الاختبار، أو بعد إنهائه ما دامت النتيجة لم تُعتمد.

**حساب الدرجة:** كل سورة تبدأ من 10 ويُخصم منها لكل خطأ قيمته في الإعدادات، ولا تنزل عن الصفر. ودرجة الاختبار متوسط درجات السور مقرّبًا لمنزلة عشرية، والنجاح بلوغ `passScore`. وتُحفظ القواعد المستعملة ودرجة كل سورة مع النتيجة، فلا يغيّرها تعديل الإعدادات لاحقًا.

ومواعيد المعلمة المتاحة هي نفسها مواعيد اختبار القبول (`/teacher/admission/slots`)، و`bookedFor` فيها `ADMISSION` أو `STAGE_EXAM` أو `null`.

### الطالبة: `/me/stage-exams`

| المسار | الوظيفة |
|---|---|
| `GET /me/stage-exams` | `{ mode, holdsBack, exams, history }`. لكل اختبار مفتوح `canBook` و`slots`، ولكل نتيجة في `history` ملاحظة المختبِرة و`items` درجة كل سورة وعدد أخطائها |
| `POST /me/stage-exams/:id/book` | `{ slotId }` حين تكون الإعدادات `STUDENT`. `409 slot_taken` |
| `POST /me/stage-exams/:id/voice-ticket` | تذكرة دخول غرفة الاختبار بعد أن تبدأه المختبِرة |

## دروس التدبر للمسارات

درس لسورة واحدة ومسار واحد وقسم واحد. طريقته `LIVE` (غرفة صوتية جماعية على LiveKit، الحضور تلقائي عند الدخول) أو `LINK` (رابط خارجي، الطالبة تسجّل حضورها ثم يؤكده الشيخ أو المشرفون). الحضور يُحتسب في بوابة السورة (`lessonAttendedAt` و`lessonConfirmedAt`)، وإن لم تُفتح البوابة بعد يُحتسب عند فتحها. إشعارات: عند الإضافة، وتغيير الموعد، والإلغاء، وقبل الموعد بـ 15 دقيقة، وعند بدء الجلسة. الحالة: `SCHEDULED` ثم `LIVE` ثم `ENDED`، أو `CANCELLED`. درس الرابط ينتهي بعد مدته تلقائيًا، والجلسة المنسية تُغلق بعد مدتها بساعتين.

### الإدارة: `/admin/tadabbur-lessons` (ADMIN، والموظف بصلاحية `content.manage`)

| المسار | الوظيفة |
|---|---|
| `GET /admin/tadabbur-lessons?surah=` | دروس السورة، ولكل درس `attended`، و`guestSheikh` و`inviteToken` لدرس شيخه ضيف، و`guestToken` لرابط الضيوف إن أُنشئ |
| `GET /admin/tadabbur-lessons/staff` | من يصلح شيخًا أو مشرفًا على الجلسة: المعلمات والمشرفات والإدارة |
| `POST /admin/tadabbur-lessons` و`PUT /:id` | `{ surah, trackTemplateId, section, title, mode, link, sheikhId, guestSheikhName, hostIds, scheduledAt, durationMinutes }`. واحد فقط من `sheikhId` (من الفريق) و`guestSheikhName` (ضيف بالاسم). التعديل للمجدول فقط: `409 lesson_not_editable`. `400 unknown_track` و`unknown_staff`. يرجع الدرس مع `inviteToken` |
| `POST /admin/tadabbur-lessons/:id/invite` | رابط جديد للشيخ الضيف `{ inviteToken }`، والقديم يتوقف ويخرج صاحبه من الجلسة. `409 no_guest_sheikh` |
| `POST /admin/tadabbur-lessons/:id/guest-link` | رابط الضيوف `{ guestToken }` لدرس `LIVE`: يُنشأ أول مرة، ثم يُجدَّد فيتوقف القديم ويخرج من دخل به من الجلسة. `409 not_a_live_lesson` و`lesson_over` |
| `DELETE /admin/tadabbur-lessons/:id` | إلغاء، مع إشعار |

### الشيخ والمشرفون على الجلسة: `/staff/tadabbur-lessons` (كل أدوار اللوحة؛ الخدمة تتحقق أنه الشيخ أو مشرف عليه أو له `content.manage`)

| المسار | الوظيفة |
|---|---|
| `GET /staff/tadabbur-lessons` | دروسي القادمة والقائمة، ولكل درس `role`: `SHEIKH` أو `HOST` أو `ADMIN` |
| `GET /staff/tadabbur-lessons/:id` | الدرس و`students`: كل طالبات المسار والقسم، بحضور كل واحدة (`joinedAt`, `declaredAt`, `confirmedAt`) و`inRoom` و`gate` |
| `POST /:id/start` | يبدأ جلسة `LIVE`، يشعر الطالبات، ويرجع `{ url, token }`. `503 voice_rooms_unavailable` بلا إعدادات LiveKit |
| `POST /:id/ticket` | تذكرة العودة لجلسة قائمة |
| `POST /:id/end` | إنهاء الجلسة وإخراج الجميع |
| `POST /:id/mute-all` | سحب الميكروفون من كل الطالبات |
| `POST /:id/remind` | `{ studentId? }`: لطالبة واحدة، أو لكل من ليست في الجلسة. يرجع `{ sent }` |
| `POST /:id/students/:studentId/speak` | `{ speaking }`: السماح بالكلام أو الكتم |
| `POST /:id/students/:studentId/lower-hand` و`/remove` | إنزال اليد، الإخراج من الجلسة |
| `POST /:id/students/:studentId/confirm` و`/reject` | تأكيد الحضور (أو تسجيله يدويًا)، ورفض حضور سجّلته الطالبة مع إشعار |

### الشيخ الضيف: `/lesson-invites/:token` (عام، بلا جلسة، 60 طلبًا في الدقيقة لكل IP)

لدرس `LIVE` شيخه ضيف من خارج المنصة. رابط الدعوة في اللوحة `/lesson-invite#<token>`: التوكن بعد `#` فلا يصل لسجلات أي خادم. الرابط يصل لغرفة هذا الدرس فقط: لا قائمة طالبات ولا إشعارات ولا حضور. `404 invite_not_found` لرابط جُدّد أو درس تغيّر شيخه.

| الطريقة والمسار | ملاحظات |
|---|---|
| `GET /lesson-invites/:token` | `{ title, surah, surahName, trackName, section, scheduledAt, durationMinutes, status, sheikhName, opensAt, canEnter }` |
| `POST /:token/enter` | تذكرة الغرفة بدور `SHEIKH`، ويبدأ الدرس المجدول ويشعر الطالبات. يُفتح قبل الموعد بنصف ساعة: `409 lesson_too_early` |
| `POST /:token/end` و`/mute-all` | إنهاء الجلسة، وكتم الجميع |
| `POST /:token/students/:studentId/speak` | `{ speaking }` |
| `POST /:token/students/:studentId/lower-hand` و`/remove` | إنزال اليد، والإخراج من الجلسة |

### ضيوف الدرس: `/lesson-guests/:token` (عام، بلا جلسة، 60 طلبًا في الدقيقة لكل IP، والدخول 10)

رابط واحد لكل درس `LIVE` يدخل به أي عدد من الضيوف (عالم زائر، ولي أمر، مراقب) بالاسم فقط، دون حساب. رابطه في اللوحة `/lesson-guest#<token>`، والتوكن بعد `#`. الضيف مستمع كالطالبة: يرفع يده، ويُسمح له بالكلام أو يُخرج بمسارات الطالبة نفسها (`/students/:id/...`) بمعرّفه في الغرفة الذي يبدأ بـ`guest_`. لا يفتح الجلسة، ولا يصل لقائمة الطالبات ولا الإشعارات ولا الحضور. القسم لا يُتحقق منه، فمن يصله الرابط تختاره الإدارة. `404 guest_link_not_found` لرابط جُدّد أو درس صار برابط خارجي.

| الطريقة والمسار | ملاحظات |
|---|---|
| `GET /lesson-guests/:token` | `{ title, surah, surahName, trackName, section, scheduledAt, durationMinutes, status, sheikhName, canEnter }`، و`canEnter` حين تكون الجلسة قائمة |
| `POST /:token/enter` | `{ name }` من 2 إلى 60 حرفًا بعد التنظيف. تذكرة الغرفة `{ url, token, title }` بدور `STUDENT`. `409 lesson_not_started` قبل بدء الجلسة و`lesson_over` بعدها |

### الطالبة: `/me/tadabbur-lessons`

| المسار | الوظيفة |
|---|---|
| `GET /me/tadabbur-lessons` | دروس مسارها وقسمها القادمة والقائمة وما مضى عليه أقل من أسبوع. `link` يظهر قبل الموعد بساعة. `attended` و`confirmed` |
| `POST /me/tadabbur-lessons/:id/join` | تذكرة الغرفة `{ url, token, title }`، والدخول حضور مؤكد. تدخل بلا ميكروفون، وترفع يدها بخاصية `hand` (وقت الرفع) على نفسها |
| `POST /me/tadabbur-lessons/:id/attended` | لدرس `LINK` بعد بدء موعده |

## المعلمة: `/teacher` (TEACHER فقط)

| المسار | الوظيفة |
|---|---|
| `GET /teacher/students/:id/record` | تبويبات الملف: `memorized` و`days` و`recitations` و`stageExams` و`attendance` و`tasks` |
| `GET /teacher/stage-exams` | `{ passScore, items }` ما سجلته المعلمة |
| `GET /teacher/announcements` | ما يصل المعلمة من الإعلانات |
| `POST /teacher/gates/:id/lesson/confirm` و`/lesson/reject` | تأكيد حضور درس التدبر أو رفضه. الاعتماد قبل التأكيد يعيد `409 lesson_not_confirmed` |
| `GET /teacher/home` | `circles` و`stats` و`today` (مع `wird` و`delay`) و`nextSession` |
| `GET /teacher/students?page&limit&search` | `{ total, items }` مع `status` و`progress` و`commitment` و`delay` و`wird` و`passedSurahs` و`nextGate` |
| `GET /teacher/students/:id` | الملف مع `attendance` و`week` و`gates` و`evaluations` و`segments` |
| `GET /teacher/surahs` | السور وعدد آياتها |
| `GET /teacher/recitations?page&limit&studentId` | سجل التسميع |
| `POST /teacher/recitations` | `{ studentId, surah, fromAyah, toAyah, score, note?, segmentStatus, attendance }` |
| `POST /teacher/attendance` | `{ studentId, attendance }` بلا تسميع، و`attendance`: `PRESENT` أو `LATE` أو `ABSENT` أو `EXCUSED`. إعادة الحفظ في اليوم نفسه تصحّح السجل |
| `GET /teacher/attendance` | كشف اليوم: `date` و`circles` ولكل حلقة `students` مع `attendance` أو `null` |
| `POST /teacher/attendance/sheet` | `{ entries: [{ studentId, attendance, seen? }] }` و`seen` ما عرضه الكشف لها (أو `null`). يُحفظ كله أو لا شيء منه، إلا من تغيّر يومها بعد فتح الصفحة فيبقى كما هو ويُعاد في `{ kept: [studentId] }` |
| `GET /teacher/tasks?status` | `status`: `ongoing` أو `overdue` أو `done`، مع `completed` و`total` |
| `POST /teacher/tasks` | `{ title, description?, studentId?, circleId?, recurrence, dueAt?, deadlineMinutes? }` |
| `DELETE /teacher/tasks/:id` | أرشفة |
| `GET /teacher/sessions?kind&page&limit` | `kind`: `RECITATION` أو `CORRECTION` أو `ISMA`، أو أكثر من نوع مفصولة بفاصلة |
| `POST /teacher/sessions` | `{ kind, title, scheduledAt, studentId?, circleId?, entryMode? }`. `ISMA` (حلقة الإسماع) للحلقة كاملة، و`entryMode`: `OPEN` (الجميع في الجلسة) أو `TURN` (كلٌّ عند دوره) |
| `GET /teacher/sessions/:id` | جلسة واحدة |
| `POST /teacher/sessions/:id/start` و`/end` و`/cancel` | تغيير الحالة. البدء يرسل تنبيهًا للطالبة، والإنهاء يغلق الغرفة الصوتية للطرفين |
| `POST /teacher/sessions/:id/voice-ticket` | `{ ticket, iceServers }` لجلسة جارية مع طالبة واحدة أو لحلقة إسماع. التذكرة لمرة واحدة وتنتهي بعد دقيقة. جلسة حلقة كاملة غير الإسماع: `group_voice_unsupported` |
| `POST /teacher/sessions/:id/group-ticket` | `{ url, token }` لغرفة LiveKit الجماعية في جلسة تصحيح جارية للحلقة كاملة: الكل يسمع الكل والميكروفونات مفتوحة. `session_not_live` قبل البدء، و`voice_rooms_unavailable` دون إعداد LiveKit |
| `POST /teacher/sessions/:id/group/students/:studentId/mute` | 204. يطفئ ميكروفون الطالبة، ولها أن تشغّله ثانية. `not_in_room` إن لم تكن في الغرفة |
| `POST /teacher/sessions/:id/group/mute-all` | 204. يطفئ ميكروفونات كل الطالبات في الغرفة |
| `POST /teacher/sessions/:id/group/students/:studentId/remove` | 204. يخرج الطالبة من الغرفة |
| `POST /teacher/sessions/:id/evaluation` | تقييم جلسة تسميع منتهية، مرة واحدة |
| `POST /teacher/sessions/:id/notes` | `{ notes }` لجلسة تصحيح منتهية |
| `GET /teacher/sessions/:id/isma` | حلقة الإسماع: `{ entryMode, turns }`، ولكل دور `position` و`status` (`WAITING`/`ACTIVE`/`DONE`) و`attendance` و`joinedAt` و`online` و`ahead` و`marks` و`evaluation`. يُنشأ الدور من الحلقة عند البدء، ويصل كل طالبة رقم دورها |
| `PUT /teacher/sessions/:id/isma/order` | `{ turnIds }` الترتيب الكامل. من تغيّر مكانه ممن ينتظر يصله إشعار برقم دوره الجديد |
| `POST /teacher/sessions/:id/isma/turns/:turnId/activate` و`/finish` | بدء دور طالبة (وينتهي دور من قبلها) أو إنهاؤه. صاحبة الدور والتالية يصلهما إشعار |
| `POST /teacher/sessions/:id/isma/turns/:turnId/marks` | `{ kind: 'MISTAKE' \| 'WARNING' }`. و`PATCH /isma/marks/:markId` `{ note }`، و`DELETE /isma/marks/:markId` |
| `PUT /teacher/sessions/:id/isma/turns/:turnId/attendance` | `{ attendance }` ويُكتب في كشف حضور اليوم فورًا |
| `POST /teacher/sessions/:id/isma/turns/:turnId/evaluation` | حقول تقييم الجلسة نفسها، أثناء الجلسة. مرة واحدة لكل طالبة في الجلسة |
| `GET /teacher/correction/scope` | لمعلمة التصحيح فقط (غيرها `not_correction_teacher`): `{ tracks, circles, students }` من مساراتها، والحلقات هي حلقات طالبات المسار أيًّا كان مسار الحلقة |
| `POST /teacher/correction/sessions` | `{ title, scheduledAt, trackId, mode, audience, circleIds?, studentIds? }`. `mode`: `GROUP` بلا طابور، و`STUDENT_QUEUE` طابور طالبات، و`CIRCLE_QUEUE` طابور حلقات، و`SINGLE` طالبة واحدة في غرفة فردية (`audience: 'STUDENTS'` وطالبة واحدة). `audience`: `TRACK` أو `CIRCLES` أو `STUDENTS`. الأكواد: `not_correction_track` و`correction_no_students` و`student_not_in_track` و`correction_no_circles`. المسار والحلقات يُحدَّثان عند البدء بمن انضم بعد الجدولة. لا تؤثر في الخطة ولا في كشف الحضور. إنشاء `CORRECTION` من `POST /teacher/sessions` صار لمعلمة التصحيح وحدها |
| `POST /teacher/correction/sessions/:id/participants` | `{ circleIds?, studentIds? }` قبل الجلسة أو أثناءها، ويُضافون آخر الطابور. يعيد `{ added }` |
| `GET /teacher/correction/sessions/:id/room` | `{ mode, audience, track, turns, circles }`: لكل طالبة `position` و`status` و`circle` و`online`، ولكل حلقة `position` و`status` و`students` و`online` |
| `PUT /teacher/correction/sessions/:id/order` و`/circle-order` | `{ ids }` الترتيب الكامل لطابور الطالبات أو الحلقات |
| `POST /teacher/correction/sessions/:id/turns/:turnId/activate` و`/finish` | دور طالبة في `STUDENT_QUEUE`، و`/circles/:rowId/activate` و`/finish` لدور حلقة في `CIRCLE_QUEUE`. الخادم يفتح الميكروفون في غرفة LiveKit لصاحبة الدور فقط، ويضع على كل طالبة في الغرفة الخاصية `queue` (JSON: `mode` و`speaking` و`position` و`ahead` و`status`) |
| `POST /teacher/sessions/:id/isma/notify` | `{ kind: 'TURN_REMINDER' \| 'CUSTOM', studentId?, title?, body? }`. التذكير يصل من ينتظر برقم دوره وكم بقي قبله وقت الإرسال، والمخصص يصل الجميع أو طالبة واحدة. يعيد `{ sent }` |
| `GET /teacher/gates` | البوابات بانتظار القرار، بشروطها و`readyForDecision`، مع `reflection` وهو ما كتبته الطالبة عن الدرس |
| `POST /teacher/gates/:id/approve` | `{ score }` أو `{ score: null }` إذا لم يكن الاختبار مطلوبًا |
| `POST /teacher/gates/:id/return` | `{ note }` يعيد التغليف والاختبار وتبقى البوابة مفتوحة |
| `GET /teacher/skip-requests` | طلبات التجاوز |
| `POST /teacher/skip-requests/:id/approve` و`/reject` | القرار |
| `POST /teacher/stage-exams` | `{ studentId, stage, score }` تسجيل يدوي. النجاح فيه يُغلق الاختبار المباشر المفتوح للسُّبع نفسه |
| `GET /teacher/reports?period=week\|month` | لكل طالبة: `attendanceRate` و`averageScore` و`recitations` و`completion` و`delay` و`nextGate` و`passedGates` |
| `GET /teacher/reports/weekly-pages` | آخر 4 أسابيع لكل مسار: `memorized` الأوجه المحفوظة، و`reviewed` الأوجه التي سمعتها المعلمة |
| `GET /teacher/transfers` | طلبات النقل الواردة |
| `POST /teacher/transfers/:id/accept` و`/reject` | قرار المعلمة |

ملاحظات:
- `attendance`: `PRESENT` أو `LATE` أو `ABSENT`. مع `ABSENT` يجب أن يكون `score` و`segmentStatus` قيمتهما `null`، وغير ذلك يجب إرسال `score`.
- `segmentStatus`: `MASTERED` أو `NEEDS_REVIEW`. `recurrence`: `DAILY` أو `ONCE`، و`dueAt` مطلوب مع `ONCE` فقط.
- حالات الجلسة `SCHEDULED` ثم `IN_PROGRESS` ثم `COMPLETED`، أو `CANCELLED`. «بانتظار التقييم» هي `COMPLETED` مع `evaluated: false`، و`student: null` تعني الحلقة كاملة.
- أكواد البوابة: `gate_conditions_unmet` و`exam_not_due` و`score_required` و`score_below_pass`.

## المشرفة: `/supervisor` (SUPERVISOR فقط، وداخل نطاقها)

| المسار | الوظيفة |
|---|---|
| `GET /supervisor/home` | `stats` و`circles`: حلقات المعلمات المسندات إليها |
| `GET /supervisor/circles` | لكل حلقة: `teacher` و`students` و`capacity` و`attendance` و`commitment` و`weeklyRecitations` |
| `POST /supervisor/circles` | `{ name, teacherId, trackId, capacity?, hasRecitation? }`. لكل حلقة مسار واحد، وللمسار عدة حلقات حسب عدد الطالبات. الكودان: `teacher_busy` و`unknown_track` |
| `PATCH /supervisor/circles/:id` | `{ name?, teacherId?, capacity?, hasRecitation? }`، و`null` في المعلمة يزيلها. طريقة تسميع الحلقة (`recitationMode`) تضبطها الإدارة وحدها (`PATCH /admin/circles/:id`)، فإرسالها هنا يُرفض؛ وتغيير المعلمة إلى معلم من قسم الرجال يُرفض إن كانت الحلقة مضبوطة على `LIVE` (`recitation_mode_not_for_section`). `hasRecitation: false` (ليست حلقة إسماع) يُخفي مرحلة التسميع من ورد طالباتها ويمنع جلسات التسميع والإسماع والتسجيلات فيها (`circle_has_no_recitation`). عند تغيير المعلمة تُلغى جلسات السابقة القادمة. الأكواد: `teacher_busy` و`capacity_below_students` |
| `DELETE /supervisor/circles/:id` | أرشفة، والحلقة يجب أن تكون فارغة (`circle_not_empty`) |
| `POST /supervisor/circles/:id/students` | `{ studentId }`، وتكون الطالبة على مسار الحلقة ولا أثر لعمرها. الأكواد: `circle_full` و`already_assigned` و`track_mismatch` و`circle_has_no_track` |
| `DELETE /supervisor/circles/:id/students/:studentId` | تعود الطالبة إلى غير المسندات، وتبقى خطتها وسجلها، ويُلغى طلب نقلها المفتوح وجلساتها المجدولة في الحلقة |
| `PUT /supervisor/circles/order` | `{ circleIds }` بكل حلقات النطاق بالترتيب الجديد. الكود: `order_out_of_date` |
| `PUT /supervisor/circles/:id/students/order` | `{ studentIds }` بكل طالبات الحلقة بالترتيب الجديد. الكود: `order_out_of_date` |
| `GET /supervisor/teachers` | لكل معلمة: `phone` و`circles` و`available` |
| `GET /supervisor/teachers/:id` | `account` و`stats` و`nextSession` و`circles` و`students` |
| `PATCH /supervisor/teachers/:id` | `{ fullName?, phone? }`. البريد والإيقاف وإعادة ضبط الدخول للإدارة فقط. الكود: `identity_taken` |
| `GET /supervisor/teachers/:id/activity` | سجل عملها |
| `GET /supervisor/distribution` | `circles` بطالباتها، و`unassigned` كاملة بلا حد، و`transfers` المفتوحة |
| `POST /supervisor/transfers` | `{ studentId, toCircleId }`. الكود: `transfer_in_progress` |
| `POST /supervisor/transfers/:id/cancel` | إلغاء طلب مفتوح |
| `GET /supervisor/plans?circleId&teacherId&trackId` | `stats` و`behind` و`circles` بنسبة الالتزام |
| `POST /supervisor/students/:id/remind` | تنبيه واحد في اليوم، ويعيد `{ sent }` |
| `GET /supervisor/templates` | `canEdit` و`tracks` بعدد الطالبات و`circles` بمسارها |
| `PATCH /supervisor/circles/:id/track` | `{ trackId }`. الكودان: `templates_locked` و`circle_has_other_track` |
| `GET /supervisor/reports/stage?circleId&teacherId&days` | `stats` و`byCircle` و`byTrack` |
| `GET /supervisor/reports/gates?circleId&teacherId` | لكل حلقة: `passed` و`skipped` و`pending` |
| `GET /supervisor/reports/activity?days` | الحضور والتسميع والمهام والجلسات لكل حلقة ومعلمة |
| `GET /supervisor/announcements/incoming` | ما يصل المشرفة من الإدارة، مع `status` |
| `GET /supervisor/announcements` و`POST` | إعلانات النطاق: `{ audience: 'SCOPE' \| 'CIRCLE', circleId?, title, body }` |

مراحل النقل: `PENDING_ADMIN` ثم `PENDING_TEACHER` ثم `COMPLETED`، أو `REJECTED` أو `CANCELLED`. تنتقل الطالبة عند قبول المعلمة الجديدة فقط.

## الإدارة: `/admin` (ADMIN فقط)

| المسار | الوظيفة |
|---|---|
| `GET /admin/overview` | `stats` و`byCountry` و`byTrack` |
| `GET /admin/reports/program?days` | البوابات والاختبارات وتفصيل النطاقات |
| `GET /admin/audit?actorId&page&limit` | سجل التعديلات |

**الحسابات والحلقات**

| المسار | الوظيفة |
|---|---|
| `GET /admin/staff?role&page&limit` | الموظفات |
| `POST /admin/staff` | `{ fullName, email?, phone?, role, section, supervisorId?, circleId?, correctionTrackIds?, password? }`. `correctionTrackIds` للمعلمة فقط: مسارات تصحيح التلاوة التي تُسند إليها، فتظهر لها غرفة تصحيح التلاوة (`track_not_found`). `supervisorId` للمعلمة فقط: مشرفة نشطة من القسم نفسه (`unknown_supervisor` و`section_mismatch`). مع `password` تضبط الإدارة كلمة المرور ولا يصدر رابط (اللوحة ترسلها دائمًا)؛ بدونها يعيد `setupToken` يظهر مرة واحدة |
| `PATCH /admin/staff/:id` | `{ fullName?, email?, phone?, role?, section?, status?, rankId?, correctionTrackIds? }`. `correctionTrackIds` يستبدل مسارات التصحيح كلها، والقائمة الفارغة تلغيها (`only_teachers_correct` لغير المعلمة). تحويل مشرفة إلى معلمة يُرفض بـ`supervisor_has_teachers` ما دامت لها معلمات |
| `POST /admin/staff/:id/reset-credentials` | `{ password? }`. ينهي الجلسات؛ مع `password` تُستبدل كلمة المرور بها، وبدونها تُمسح ويعيد `setupToken` جديدًا |
| `GET /admin/circles` و`POST` | `{ name, teacherId?, capacity?, trackId }`. كل حلقة في القائمة معها `supervisor`: مشرفة معلمتها |
| `GET /admin/students?search&country&trackId&section&status&page&limit` | الطالبات بأرقام مقنّعة. `status`: `active` أو `awaitingAssignment` أو `suspended` |
| `POST /admin/students` | `{ fullName, phone, country, trackId, section }` |
| `PATCH /admin/students/:id` | `{ status }` |
| `GET /admin/transfers?status` | طلبات النقل، والافتراضي `PENDING_ADMIN` |
| `POST /admin/transfers/:id/approve` و`/reject` | قرار الإدارة |

رابط الإعداد في اللوحة: `/set-password?token=...`، صالح 72 ساعة ولمرة واحدة.

**إدارة المشرفات والمعلمات**

تُسند كل معلمة إلى مشرفة، فترى المشرفة معلماتها وحلقاتهن وطالباتهن، والمعلمة مسؤولة عن حلقتها. الحلقة بلا معلمة لا تتبع مشرفة. وصفوف `GET /admin/staff` فيها أيضًا `supervisor` و`circles` و`students` و`teachers`، ويقبل المسار فلتر `supervisorId` (معلمات مشرفة).

| المسار | الوظيفة |
|---|---|
| `GET /admin/supervisors/:id` | `account` و`colleagues` و`stats` و`teachers` و`circles` و`transfers` المفتوحة و`announcements`. وبلا نطاق: `stats: null` والقوائم فارغة |
| `GET /admin/teachers/:id` | `account` و`supervisors` و`stats` و`nextSession` و`circles` و`students` و`transfers` المفتوحة |
| `PATCH /admin/staff/:id` | يقبل أيضًا `email` و`phone`. الكود: `identity_taken` |
| `POST /admin/teachers/:id/move` | `{ supervisorId }` يسند المعلمة إلى مشرفة أخرى مع حلقتها وطالباتها، و`null` يتركها بلا مشرفة |
| `PATCH /admin/circles/:id` | `{ name?, capacity?, teacherId?, trackId?, hasRecitation?, recitationMode?, consolidationDays? }`، و`recitationMode` (`LIVE` أو `RECORDING` أو `BOTH`) طريقة تسميع الحلقة بدل طريقة مسارها، و`null` تتبع المسار؛ وبـ`RECORDING` لا تُجدول للحلقة جلسات تسميع ولا إسماع ولا تبدأ (`circle_recordings_only`)، وكذلك كل حلقة تسمّع بالتسجيل بمسارها إن فعّلت الإدارة `PUT /admin/settings/live-sessions`، و`LIVE` يُرفض لحلقة من قسم الرجال (`recitation_mode_not_for_section`)، و`consolidationDays` (0–7) أيام التثبيت بعد كل سورة لهذه الحلقة بدل أيام مسارها، و`null` تُعيدها لما يحدده المسار. و`null` في المعلمة يزيلها، أما المسار فيُستبدل ولا يُزال. عند تغيير المعلمة تُلغى جلسات السابقة القادمة. الأكواد: `teacher_busy` و`capacity_below_students` و`unknown_track` و`circle_has_other_track` |
| `DELETE /admin/circles/:id` | أرشفة حلقة فارغة، وتُلغى جلساتها القادمة وطلبات النقل إليها. الكود: `circle_not_empty` |
| `POST /admin/circles/:id/students` | `{ studentId }`. الأكواد: `circle_full` و`already_assigned` |
| `DELETE /admin/circles/:id/students/:studentId` | تعود الطالبة إلى انتظار الإسناد وتبقى خطتها، وتُلغى جلساتها القادمة وطلب نقلها المفتوح |
| `POST /admin/transfers` | `{ studentId, toCircleId }` يبدأ بمرحلة `PENDING_TEACHER`. الأكواد: `circle_has_no_teacher` و`already_in_circle` و`transfer_in_progress` |
| `POST /admin/transfers/:id/cancel` | إلغاء طلب مفتوح في أي مرحلة |

**المنهج**

| المسار | الوظيفة |
|---|---|
| `GET /admin/tracks` | القوالب مع `reviewDays` و`enrollment` |
| `POST /admin/tracks` | حفظ: `{ kind: 'MEMORIZATION', name, audience, duration, dailyUnit, wirdDays, consolidationDays, consolidationEnd?, wirdSteps?, repeatTarget?, reviewTarget?, encouragements? }`. `consolidationEnd` ما ينهي يوم التثبيت ويفتح السورة التالية: `DAY` (افتراضي) بمرور يوم الورد، أو `STUDENT` حين تُتمّه الطالبة فتُفتح السورة التالية في اليوم الذي يليه. بعد إتمام السورة يُرفض حفظ التالية بالكود `consolidation_pending` حتى تنتهي أيام التثبيت. `wirdSteps` قائمة مرتبة من `{ id?, kind, title, subtitle? }`، و`kind` أحد `REVIEW` و`REPEAT` (عدّادان، ولكل منهما خطوة واحدة على الأكثر) و`LISTEN` و`TASK`. تصحيح: `{ kind: 'CORRECTION', name, audience, duration, focus, sessionsPerWeek, application }` |
| `PATCH /admin/tracks/:id` | الحقول نفسها و`active`. الأكواد: `track_has_progress` و`field_not_for_this_track` |
| `GET /admin/gate-rules` | `conditions` و`tracks` بحالتها (ومعها `stageExamMode`)، و`stageExam` |
| `PUT /admin/gate-rules/conditions` | `{ tafsir, wrap, wrapCount, exam, passScore, examDelayDays }` |
| `PATCH /admin/gate-rules/tracks/:id` | `{ mode: 'ACTIVE' \| 'RELAXED' \| 'TEACHER' \| 'PAUSED' }` |
| `GET /admin/gate-exceptions` و`POST` و`DELETE /:id` | `{ studentId, type, reason, expiresAt? }`، و`type`: `SKIP_WRAP` أو `SKIP_TAFSIR` أو `RELAXED_GATE` أو `POSTPONE_EXAM` |
| `GET /admin/tadabbur` | 114 سورة بحالتها: `complete` أو `draft` أو `empty` |
| `GET /admin/tadabbur/:surah` و`PUT` | `{ lessonType, sheikh, schedule, link, journaling, published, tasks: [{ id?, title, note }] }`. الكود: `incomplete_content` |

**محتوى المصحف**

| المسار | الوظيفة |
|---|---|
| `GET /admin/quran-content` | `facts` و`translations` |
| `POST /admin/translations` | `multipart/form-data`: `file` (JSON أو CSV حتى 20MB) و`language` و`source` |
| `GET /admin/translations/:id/preview?surah&ayah` | معاينة آية |
| `POST /admin/translations/:id/approve` و`/reject` | القرار |

الملف صفوف فيها `surah` و`ayah` و`text`، ويغطي كل الآيات الـ 6236 مرة واحدة. الأكواد: `unsupported_file_type` و`unreadable_file` و`invalid_translation_rows` و`invalid_ayah_reference` و`markup_not_allowed` و`incomplete_translation` و`file_required`.

**الإعدادات**

| المسار | الوظيفة |
|---|---|
| `GET /admin/settings` | `features` و`permissions` و`pledges` و`pages` و`languagePacks` |
| `PUT /admin/settings/features` | `{ englishEnabled, smartRecitation, offlineRecitation, encouragementEnabled }` |
| `PUT /admin/settings/permissions` | `{ openRecord, editTemplates }` |
| `PUT /admin/settings/live-sessions` | `{ blockRecordingCircles }` (افتراضيًا `false`). مع `true` تُمنع جلسات التسميع والإسماع عن كل حلقة تسمّع بالتسجيل، بمسارها أو بطريقتها الخاصة، وحلقات الرجال التي تسمّع بالطريقتين معها (`circle_recordings_only`). ومع `false` تُمنع فقط الحلقة المضبوطة هي نفسها على `RECORDING`. ويظهر في `GET /admin/settings` باسم `liveSessions` |
| `PUT /admin/settings/pledges` | `{ items }` ثلاثة بنود، ويرفع رقم الإصدار |
| `PATCH /admin/settings/pages/:slug` | `{ title, body }` |
| `POST /admin/settings/languages/:code` | `multipart/form-data`: `file` JSON حتى 2MB، و`code`: `ar` أو `en` |

**التحفيز**

| المسار | الوظيفة |
|---|---|
| `GET /admin/motivation` | `messages` و`messagesEnabled` و`certificates` و`topCircles` |
| `GET /admin/badges` | `{ badges }` كل الشارات بشكلها وقاعدتها وعدد من حصلن عليها |
| `POST /admin/badges` و`PATCH /:id` | `{ label, condition, look: { visual: ICON\|EMOJI\|IMAGE, icon? }, color, audience: STUDENTS\|STAFF\|EVERYONE, trigger: MANUAL\|SURAH_PASSED\|PAGES_MEMORIZED\|WIRD_DAYS\|TRACK_COMPLETED, threshold, supervisorCanAward, active }`. في التعديل تُرسل `trigger` و`threshold` و`audience` معًا. الشارة التلقائية للطالبات فقط |
| `DELETE /admin/badges/:id` | تُسحب من كل من يحملها |
| `PUT /admin/badges/:id/image` | ملف `file` بصيغة PNG بأبعاد 256×256 بالضبط، حتى 512KB. يعيد `{ imageUrl }` |
| `GET /badges/:id/image` | عام دون دخول، يُخزَّن في الذاكرة المؤقتة لأن عنوانه يتغير مع الصورة |
| `GET /staff/badges/awardable` (إدارة، مشرفة) | الشارات المفعّلة التي يمكنها منحها |
| `GET /staff/badges/recipients?kind=STUDENT\|STAFF&q=` (إدارة، مشرفة) | المشرفة: طالبات حلقات نطاقها ومعلماته. الإدارة: الجميع |
| `GET /staff/badges/awards?page&limit` و`POST` و`DELETE /:badgeId/:userId` (إدارة، مشرفة) | `{ badgeId, userId, note? }`. المشرفة تسحب ما منحته فقط |
| `GET /staff/badges/mine` (كل الطاقم) | الشارات التي وصلت صاحبة الحساب، وفيها `pinned` |
| `PUT /staff/badges/mine/pins` (كل الطاقم)، و`PUT /me/badges/pins` (الطالبة) | `{ badgeIds }` حتى 3 بالترتيب، تظهر بجانب الاسم. القائمة الفارغة تلغي التثبيت |
| `GET /staff/badges/showcase?ids=a,b` (كل الطاقم) | `{ [userId]: { pinned, total } }` حتى 100 مستخدم. المثبتة، أو أحدث 3 إن لم تثبّت شيئًا. يُستبعد من ليس في نطاق صلاحيتها |
| `GET /staff/badges/of/:userId` (كل الطاقم) | كل شارات المستخدم لصفحة ملفه. الإدارة: الجميع. المشرفة: نفسها وطالبات نطاقها ومعلماته. المعلمة: نفسها وطالبات حلقتها ومشرفات نطاقها |
| `POST /admin/encouragement-messages` و`DELETE /:id` | `{ text }` |
| `POST /admin/circles/:id/honor` | مرة واحدة في الشهر |
| `GET /admin/teacher-incentives?page&limit` | تحفيزات المعلمات، المجدولة أولًا ثم المرسلة. كل عنصر فيه `teacher` (أو `null` للجميع) و`sendAt` و`sentAt` و`recipients` و`status`: `scheduled` أو `sent` |
| `POST /admin/teacher-incentives` | `{ title, body, teacherId?, sendAt? }`. دون `teacherId` يصل كل المعلمات النشطات، ودون `sendAt` يُرسل فورًا ويعيد `recipients`. الموعد القادم يُجدول ويُرسل خلال دقيقة من حلوله، و`recipients` حينها `null`. الأكواد: `scheduled_in_past` و`not_found` و`account_suspended` |
| `DELETE /admin/teacher-incentives/:id` | يلغي تحفيزًا مجدولًا لم يُرسل، والمرسل يبقى سجلًا (`404` له) |

**الإعلانات والتنبيهات**

| المسار | الوظيفة |
|---|---|
| `GET /admin/broadcasts?kind&page&limit` | `kind`: `ANNOUNCEMENT` أو `ALERT`، مع `status`: `visible` أو `scheduled` أو `ended` |
| `POST /admin/broadcasts` | `{ kind, title, body, audience, startsAt?, endsAt? }`. `audience`: `{ type: 'ALL' }` أو `{ type: 'TRACK', trackId }` أو `{ type: 'CIRCLE', circleId }` |
| `POST /admin/broadcasts/:id/end` و`DELETE /:id` | إنهاء أو حذف إعلان |

التنبيه يصل فورًا ويعيد `recipients`، وليس له فترة ظهور.

## لم يُنفذ

- **رؤى الذكاء الاصطناعي** في الصفحة الرئيسية: لا يوجد مصدر لها، فاعرضها فارغة أو أخفِها بدل النصوص التجريبية.
- **تصميم الشهادة:** المتاح قائمة من أتممن مساراتهن، وليس توليد ملف الشهادة.
- **الإشعارات خارج التطبيق:** الإشعار يُحفظ ليظهر داخل التطبيق، ولا يوجد إرسال Push بعد.

## الأقسام (رجال ونساء)

- لكل مستخدم `section`: `WOMEN` أو `MEN`. الطالب يختاره عند التسجيل (`section: 'women' | 'men'`) ويعود في `/me`.
- لا تجمع حلقة بين القسمين: ضم طالب أو نقله أو إسناد معلم أو اختبار قبول من القسم الآخر يعيد `409 section_mismatch`. ولا يتغير قسم معلم في حلقاته طلاب من القسم الآخر (`409 section_mismatch`)، والحلقة الفارغة تنتقل معه.
- النصوص المكتوبة للقسمين تستعمل `{{للرجال|للنساء}}`، مثل «{{اختر|اختاري}}» أو «أحسنت{{|ِ}}». الإشعارات تُحل لكل مستلم في الخادم، والتطبيق يحل ما تكتبه الإدارة من محتوى.
