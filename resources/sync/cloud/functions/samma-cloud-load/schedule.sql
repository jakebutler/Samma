create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('samma-cloud-load','15 9 * * *',$job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='samma_load_url'),
    headers := jsonb_build_object('Authorization','Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name='samma_load_token')),
    body := '{}'::jsonb);
$job$);
