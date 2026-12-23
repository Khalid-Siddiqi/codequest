-- Reference PDFs for an exam, kept in a private Storage bucket under
-- "<exam id>/<file name>.pdf". Admins manage them; a student can read (and
-- list) them only while their own attempt at that exam is in progress, so
-- they stay hidden before the exam and after the student submits.
-- Skipped where there is no Storage schema (the PGlite test database).
do $outer$
begin
  if not exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    raise notice 'storage schema missing: exam-resources bucket not created';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('exam-resources', 'exam-resources', false, 26214400, array['application/pdf'])
  on conflict (id) do update
    set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

  execute 'drop policy if exists exam_resources_admin_all on storage.objects';
  execute $p$
    create policy exam_resources_admin_all on storage.objects
      for all to authenticated
      using (bucket_id = 'exam-resources' and public.is_admin())
      with check (bucket_id = 'exam-resources' and public.is_admin())
  $p$;

  execute 'drop policy if exists exam_resources_student_read on storage.objects';
  execute $p$
    create policy exam_resources_student_read on storage.objects
      for select to authenticated
      using (
        bucket_id = 'exam-resources'
        and exists (
          select 1 from public.exam_attempts a
          where a.student_id = auth.uid()
            and a.status = 'in_progress'
            and a.exam_id::text = (storage.foldername(name))[1]
        )
      )
  $p$;
end
$outer$;
