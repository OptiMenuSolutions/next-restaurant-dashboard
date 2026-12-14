// Disposable PostgreSQL only; no environment files or connected projects.
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { projectionTestSQL as q, projectionTestConnection } from './validate-projection-benchmarks.js';
import { prepareWasteRiskAssessment, commitWasteRiskAssessment } from '../lib/wasteRiskStorage.js';
import { readWasteAssessment } from '../lib/wasteAssessmentReader.js';
import { assessProjectedWasteRisk } from '../lib/wasteRiskProjection.js';
import { projectionCalibrationKey } from '../lib/projections/settings.js';
import { shiftProjectionDate as shift } from '../lib/projections/businessTime.js';
import { fillDishTickets, recommendationHistory } from '../lib/ai/fillDishTickets.js';

const id = n => `91000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const REST=id(1), ING=id(2), DISH=id(3), BATCH=id(4), RUN=id(5), OWNER=id(6);
const lit = v => `'${JSON.stringify(v).replaceAll("'","''")}'::jsonb`;
const bad = (sql,re) => assert.throws(()=>q(sql),e=>re.test(e.stderr||e.message));
const read = i => JSON.parse(q(`set role service_role; select public.waste_projection_read(
  '${REST}','${i.inventoryCutoff}',array['${BATCH}']::uuid[],'${i.assessedAt}');`));
const rpcSql = (name,p) => name==='restaurant_inventory_policy'
  ? `coalesce(public.restaurant_inventory_policy('${p.p_restaurant_id}'::uuid),'null'::jsonb)`
  : name==='waste_projection_read'
  ? `public.waste_projection_read('${p.target}','${p.cutoff}',array[${p.batch_ids.map(x=>`'${x}'`).join(',')}]::uuid[],'${p.at_time}')`
  : `public.waste_projection_commit('${p.target}','${p.request_id}',${p.expected_version},${lit(p.snapshot)},${lit(p.outcome)},${p.correction?lit(p.correction):'null'})`;
const client={rpc:async(name,p)=>{
  try {
    return {data:JSON.parse(q(`set role service_role; select ${rpcSql(name,p)};`)),error:null};
  } catch(e) { return {data:null,error:{message:e.stderr||e.message,code:'DATABASE_ERROR'}}; }
}};
let input, plan, saved;

test('storage appends a settings version without changing calibration',()=>{
  const before=JSON.parse(q(`select settings from public.projection_setting_versions
    where restaurant_id is null order by effective_at desc offset 1 limit 1;`));
  const after=JSON.parse(q(`select settings from public.projection_setting_versions where restaurant_id is null order by effective_at desc limit 1;`));
  assert.equal(after.waste_recipe_uncovered_share_max,0.1);
  assert.equal(projectionCalibrationKey(4,before),projectionCalibrationKey(4,after));
  assert.equal(q(`select projection_private.check_settings((select settings from public.projection_setting_versions where restaurant_id is null order by effective_at limit 1));`),'t');
  assert.equal(q(`set role service_role;
    select projection_private.check_settings('{"waste_recipe_uncovered_share_max":0.1}',true);`),'t');
  for(const value of ['null','"0.1"','-0.1','1.1']) assert.equal(q(`select projection_private.check_settings('{"waste_recipe_uncovered_share_max":${value}}',true);`),'f');
  q(`insert into public.restaurants(id,user_id,name,operational_timezone) values('${REST}','${OWNER}','Waste fixture','UTC');
    insert into public.projection_restaurant_config(restaurant_id,enabled) values('${REST}',true);
    insert into public.projection_setting_versions(restaurant_id,model_major,effective_at,settings) values('${REST}',4,clock_timestamp(),'{"business_day_cutoff_minutes":0}');
    insert into public.projection_dishes(id,restaurant_id,style_category,forecastable) values('${DISH}','${REST}','Neutral',true);
    alter table public.projection_forecast_runs disable trigger user;
    insert into public.projection_forecast_runs(id,restaurant_id,run_date,model_major,global_version_id,
      settings_snapshot,settings_digest,calibration_key,source_through,trace)
    select '${RUN}','${REST}',current_date,4,id,settings,repeat('a',64),'v4',current_date-1,'{}'
      from public.projection_setting_versions where restaurant_id is null order by effective_at desc limit 1;
    alter table public.projection_forecast_runs enable trigger user;
    alter table public.projection_forecast_nights disable trigger user;
    insert into public.projection_forecast_nights(restaurant_id,run_id,target_date,days_ahead,availability,expected,low,high,confidence,trace)
    select '${REST}','${RUN}',current_date+n,n+1,'available',20,12.34567890123456,30,'low','{}' from generate_series(0,7)n;
    alter table public.projection_forecast_nights enable trigger user;
    insert into public.projection_forecast_dishes(restaurant_id,run_id,target_date,dish_id,share,expected,low,high,confidence,trace)
    select '${REST}','${RUN}',current_date+n,'${DISH}',0.3333333333333333,20,0,30,'low','{}' from generate_series(0,7)n;`);
  const archive=JSON.parse(q(`select to_jsonb(r) from public.projection_forecast_runs r where id='${RUN}';`));
  const day=archive.run_date;
  input={restaurantId:REST,assessmentDate:day,assessedAt:new Date().toISOString(),inventoryCutoff:shift(day,-1),
    timeZone:'UTC',cutoffMinutes:0,inventoryComplete:true,
    ingredients:[{restaurant_id:REST,id:ING,name:'Chicken',unit:'lb'}],
    batches:[{restaurant_id:REST,id:BATCH,ingredient_id:ING,received_date:shift(day,-3),use_by_date:shift(day,2),remaining_qty:30,unit:'lb',unit_cost:4.5}],
    forecast:{id:RUN,restaurant_id:REST,run_date:day,issued_at:archive.issued_at,source_through:shift(day,-1),model_major:4,calibration_key:'v4',
      nights:Array.from({length:8},(_,n)=>({business_date:shift(day,n),availability:'available',low:12.34567890123456,
        dishes:[{dish_id:DISH,active:true,status:'ok',share:0.3333333333333333}]}))},
    recipes:Array.from({length:8},(_,n)=>({restaurant_id:REST,business_date:shift(day,n),dish_id:DISH,active:true,complete:true,
      portions:[{ingredient_id:ING,quantity:0.12345678901234566,unit:'lb'},{ingredient_id:ING,quantity:1e-7,unit:'lb'}]}))};
});

test('RLS and direct writes are blocked; only the service role can execute storage RPCs',()=>{
  assert.equal(q(`select count(*) from pg_class where relname like 'waste_projection_%' and relkind='r' and relrowsecurity;`),'6');
  for(const role of ['anon','authenticated']) bad(`set role ${role}; select public.waste_projection_read('${REST}',current_date-1,'{}',clock_timestamp());`,/permission denied/);
  bad(`set role service_role; insert into public.waste_projection_state values('${REST}',99,null,null);`,/permission denied/);
});

test('JSONB preserves frozen quantities, lows, shares, portions and digests exactly',async()=>{
  plan=await prepareWasteRiskAssessment(client,input,id(10));
  saved=await commitWasteRiskAssessment(client,plan);
  const restored=read(input);
  assert.deepEqual(restored.frozen,plan.outcome.frozen);
  const again=assessProjectedWasteRisk({...plan.snapshot,frozen:restored.frozen});
  assert.deepEqual(again.frozen,restored.frozen);
  for(const d of restored.frozen.demands) assert.equal(d.quantity,d.basis.night_low*d.basis.weighted_portion);
  assert.equal(q(`select count(*) from information_schema.columns where table_name in('waste_projection_demands','waste_projection_cases') and data_type='numeric';`),'0');
});

test('exact retries return the existing assessment and create no additional rows',async()=>{
  const retry=await commitWasteRiskAssessment(client,plan);
  assert.equal(retry.assessment_id,saved.assessment_id); assert.equal(retry.duplicate,true);
  assert.equal(q(`select count(*) from public.waste_projection_assessments where restaurant_id='${REST}';`),'1');
  await assert.rejects(commitWasteRiskAssessment(client,{...plan,snapshot:{...plan.snapshot,batches:[]}}),/request changed/);
});

test('a competing stale plan cannot replace the first freeze',async()=>{
  await assert.rejects(commitWasteRiskAssessment(client,{...plan,request_id:id(11)}),/state changed/);
  assert.deepEqual(read(input).frozen,plan.outcome.frozen);
});

test('a normal later assessment retains freezes even when the fresh forecast changes',async()=>{
  const changed=structuredClone(input); changed.forecast.nights.forEach(n=>n.low=1000);
  const p=await prepareWasteRiskAssessment(client,changed,id(12));
  assert.deepEqual(p.outcome.frozen,plan.outcome.frozen);
  await commitWasteRiskAssessment(client,p);
});

test('a tampered frozen quantity rejects atomically, without an assessment or counter change',async()=>{
  const p=await prepareWasteRiskAssessment(client,input,id(13));
  const altered=structuredClone(p); altered.outcome.frozen.demands[0].quantity+=1;
  await assert.rejects(commitWasteRiskAssessment(client,altered),/immutable/);
  assert.equal(read(input).version,2);
});

const correction=reason=>({id:id(20),restaurant_id:REST,actor_id:OWNER,reason,source_event_id:'fixture-event-1',
  batch_ids:[BATCH],ingredient_ids:[ING],business_dates:[input.assessmentDate],dish_ids:[DISH]});

test('a foreign actor cannot authorize a correction, and no audit is left behind',async()=>{
  const c=correction('physical_count');c.actor_id=id(999);
  const p=await prepareWasteRiskAssessment(client,input,id(14),c);
  await assert.rejects(commitWasteRiskAssessment(client,p),/Unauthorized/);
  assert.equal(q(`select count(*) from public.waste_projection_corrections where restaurant_id='${REST}';`),'0');
});

test('a physical count changes stock risk without replacing demand with the new forecast',async()=>{
  const changed=structuredClone(input);changed.batches[0].remaining_qty=6;
  changed.forecast.nights.forEach(n=>n.low=1000);
  const p=await prepareWasteRiskAssessment(client,changed,id(15),correction('physical_count'));
  assert.deepEqual(p.outcome.frozen.demands,plan.outcome.frozen.demands);
  await commitWasteRiskAssessment(client,p);
  assert.equal(q(`select count(*) from public.waste_projection_corrections where restaurant_id='${REST}';`),'1');
});

test('confirmed closure appends a scoped demand version while preserving the original',async()=>{
  const c=correction('confirmed_closure');c.id=id(21);
  const p=await prepareWasteRiskAssessment(client,input,id(16),c);
  await commitWasteRiskAssessment(client,p);
  assert.equal(read(input).frozen.demands[0].quantity,0);
  assert.equal(q(`select count(*) from public.waste_projection_demands where restaurant_id='${REST}' and business_date='${input.assessmentDate}';`),'2');
});

test('dish removal and a shelf-life extension append only the authorized changes',async()=>{
  const removal=correction('dish_removal');removal.id=id(22);removal.business_dates=[shift(input.assessmentDate,1)];
  const p=await prepareWasteRiskAssessment(client,input,id(18),removal);
  await commitWasteRiskAssessment(client,p);
  assert.equal(read(input).frozen.demands[1].quantity,0);
  const changed=structuredClone(input);changed.batches[0].use_by_date=shift(input.assessmentDate,3);
  const extension=correction('storage_or_shelf_life');extension.id=id(23);
  const extended=await prepareWasteRiskAssessment(client,changed,id(19),extension);
  await commitWasteRiskAssessment(client,extended);
  input=changed;
  const restored=read(input);
  assert.equal(restored.frozen.demands.length,4);
  assert.doesNotThrow(()=>assessProjectedWasteRisk({...extended.snapshot,frozen:restored.frozen}));
});

test('an authorized extension resumes later without authorizing a fresh baseline reset',async()=>{
  const changed=structuredClone(input);changed.batches[0].use_by_date=shift(input.assessmentDate,5);
  const missing={...changed,forecast:null,recipes:[]};
  const c=correction('storage_or_shelf_life');c.id=id(26);
  const pending=await prepareWasteRiskAssessment(client,missing,id(26),c);
  assert.equal(pending.outcome.items[0].status,'unavailable');
  await commitWasteRiskAssessment(client,pending);
  const resumed=await prepareWasteRiskAssessment(client,changed,id(27));
  assert.equal(resumed.outcome.new_demands.length,2);
  await commitWasteRiskAssessment(client,resumed);
  input=changed;
  assert.equal(read(input).frozen.cases[0].coverage_through,shift(input.assessmentDate,5));
});

test('disabled restaurants cannot save; a later-record failure rolls back all inserts',async()=>{
  const p=await prepareWasteRiskAssessment(client,input,id(17));
  q(`update public.projection_restaurant_config set enabled=false where restaurant_id='${REST}';`);
  await assert.rejects(commitWasteRiskAssessment(client,p),/disabled/);
  q(`update public.projection_restaurant_config set enabled=true where restaurant_id='${REST}';`);
  const c=correction('physical_count');c.id=id(24);
  const write=await prepareWasteRiskAssessment(client,input,id(25),c);
  const corrupted=structuredClone(write);
  const extra=structuredClone(corrupted.outcome.frozen.demands.at(-1));
  extra.business_date=shift(input.assessmentDate,6);extra.basis.run_id=id(999);
  corrupted.outcome.frozen.demands.push(extra);
  const version=read(input).version;
  const audits=q(`select count(*) from public.waste_projection_corrections where restaurant_id='${REST}';`);
  const cases=q(`select count(*) from public.waste_projection_cases where restaurant_id='${REST}';`);
  await assert.rejects(commitWasteRiskAssessment(client,corrupted),/provenance mismatch/);
  assert.equal(read(input).version,version);
  assert.equal(q(`select count(*) from public.waste_projection_corrections where restaurant_id='${REST}';`),audits);
  assert.equal(q(`select count(*) from public.waste_projection_cases where restaurant_id='${REST}';`),cases);
});

test('two independent database sessions race; one commits and the other must reload',async()=>{
  const fresh=structuredClone(input);fresh.batches.push({...fresh.batches[0],id:id(7),use_by_date:shift(input.assessmentDate,6)});
  const p=await prepareWasteRiskAssessment(client,fresh,id(30));
  const {localBin,localPsql,localDir,container}=projectionTestConnection();
  const invoke=async request=>{
    const sql=`set role service_role; select public.waste_projection_commit('${REST}','${request}',${p.expected_version},${lit(p.snapshot)},${lit(p.outcome)},null);`;
    const args=localBin?['-h',localDir,'-p','55462','-XqAt','-U','postgres','-v','ON_ERROR_STOP=1','-c',sql]
      :['exec',container,'psql','-XqAt','-U','postgres','-v','ON_ERROR_STOP=1','-c',sql];
    return promisify(execFile)(localBin?localPsql:'docker',args,{encoding:'utf8',timeout:30000});
  };
  const results=await Promise.allSettled([invoke(id(30)),invoke(id(31))]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.stderr,/state changed/);
  assert.equal(read(input).version,p.expected_version+1);
  assert.equal(q(`select count(*) from public.waste_projection_demands where restaurant_id='${REST}' and business_date='${shift(input.assessmentDate,6)}';`),'1');
});

test('expiration preserves the compact result, audit, freezes and retry identity',async()=>{
  const before=read(input);
  const assessment=q(`select result from public.waste_projection_assessments where id='${saved.assessment_id}';`);
  const compact=JSON.parse(assessment);
  assert.ok(compact.items.length);
  assert.equal(compact.items[0].allocations,undefined);
  assert.equal(compact.demand_trace,undefined);
  assert.equal(q(`select p.expires_at=a.saved_at+interval '720 hours'
    from public.waste_projection_assessment_payloads p join public.waste_projection_assessments a on a.id=p.assessment_id
    where a.id='${saved.assessment_id}';`),'t');
  for(const role of ['anon','authenticated']) {
    bad(`set role ${role}; select public.waste_projection_expire_payloads();`,/permission denied/);
  }
  bad(`set role service_role; delete from public.waste_projection_assessment_payloads;`,/permission denied/);
  q(`update public.waste_projection_assessment_payloads set expires_at=clock_timestamp()-interval '1 second'
    where assessment_id='${saved.assessment_id}';`);
  assert.equal(q('set role service_role; select public.waste_projection_expire_payloads();'),'1');
  assert.equal(q('set role service_role; select public.waste_projection_expire_payloads();'),'0');
  assert.equal(q(`select result from public.waste_projection_assessments where id='${saved.assessment_id}';`),assessment);
  assert.deepEqual(read(input),before);
  assert.equal((await commitWasteRiskAssessment(client,plan)).duplicate,true);
  await assert.rejects(commitWasteRiskAssessment(client,{...plan,snapshot:{...plan.snapshot,batches:[]}}),/request changed/);
});

test('production-size read and both commits remain under one second',async t=>{
  const ingredients=Array.from({length:150},(_,n)=>({
    restaurant_id:REST,id:id(1000+n),name:`Ingredient ${n}`,unit:'lb',
  }));
  const batches=Array.from({length:400},(_,n)=>({
    ...input.batches[0],id:id(2000+n),ingredient_id:ingredients[n%150].id,
    remaining_qty:30,use_by_date:shift(input.assessmentDate,7),
  }));
  const dishes=[DISH,...Array.from({length:99},(_,n)=>id(3000+n))];
  q(`
    insert into public.projection_dishes(id,restaurant_id,style_category,forecastable)
      select d,'${REST}','Neutral',true from unnest(array[${dishes.slice(1).map(d=>`'${d}'`).join(',')}]::uuid[]) as d;
    insert into public.projection_forecast_dishes(restaurant_id,run_id,target_date,dish_id,share,expected,low,high,confidence,trace)
      select '${REST}','${RUN}',current_date+n,d.id,0.005,1,0,2,'low','{}'
      from generate_series(0,7)n cross join public.projection_dishes d where d.restaurant_id='${REST}' and d.id<>'${DISH}';
  `);
  const days=Array.from({length:8},(_,n)=>shift(input.assessmentDate,n));
  const fixture={...input,ingredients,batches,
    forecast:{...input.forecast,nights:days.map(business_date=>({
      business_date,availability:'available',low:12.34567890123456,
      dishes:dishes.map((dish_id,n)=>({dish_id,active:true,status:'ok',share:n===0?0.3333333333333333:0.005})),
    }))},
    recipes:days.flatMap(business_date=>dishes.map((dish_id,n)=>({
      restaurant_id:REST,business_date,dish_id,active:true,complete:true,
      portions:Array.from({length:6},(_,offset)=>({
        ingredient_id:ingredients[(n*6+offset)%150].id,quantity:0.125,unit:'lb',
      })),
    }))),
    assessedAt:new Date().toISOString(),
  };
  // Use a new tenant so the timed first commit has no prior waste state.
  const tenant=id(4000),run=id(4001);
  q(`
    insert into public.restaurants(id,user_id,name,operational_timezone) values('${tenant}','${OWNER}','Scaled waste fixture','UTC');
    insert into public.projection_restaurant_config(restaurant_id,enabled) values('${tenant}',true);
    insert into public.projection_dishes(id,restaurant_id,style_category,forecastable)
      select replace(id::text,'91000000','92000000')::uuid,'${tenant}',style_category,forecastable
      from public.projection_dishes where restaurant_id='${REST}';
    alter table public.projection_forecast_runs disable trigger user;
    alter table public.projection_forecast_nights disable trigger user;
    insert into public.projection_forecast_runs(id,restaurant_id,run_date,model_major,global_version_id,
      settings_snapshot,settings_digest,calibration_key,source_through,issued_at,trace)
    select case when n=0 then '${run}'::uuid else gen_random_uuid() end,'${tenant}',run_date-n,model_major,global_version_id,
      settings_snapshot,settings_digest,calibration_key,source_through-n,issued_at-n*interval '1 day',trace
      from public.projection_forecast_runs cross join generate_series(0,364)n where id='${RUN}';
    insert into public.projection_forecast_nights(restaurant_id,run_id,target_date,days_ahead,availability,expected,low,high,confidence,trace)
    select '${tenant}',r.id,r.run_date+n.days_ahead-1,n.days_ahead,n.availability,n.expected,n.low,n.high,n.confidence,n.trace
      from public.projection_forecast_runs r cross join public.projection_forecast_nights n
      where r.restaurant_id='${tenant}' and n.run_id='${RUN}';
    insert into public.projection_forecast_dishes(restaurant_id,run_id,target_date,dish_id,share,expected,low,high,confidence,trace)
    select '${tenant}',r.id,r.run_date+(d.target_date-current_date),replace(d.dish_id::text,'91000000','92000000')::uuid,
      d.share,d.expected,d.low,d.high,d.confidence,d.trace
      from public.projection_forecast_runs r cross join public.projection_forecast_dishes d
      where r.restaurant_id='${tenant}' and d.run_id='${RUN}';
    alter table public.projection_forecast_runs enable trigger user;
    alter table public.projection_forecast_nights enable trigger user;
    analyze public.projection_forecast_dishes;
    analyze public.projection_forecast_nights;
  `);
  fixture.restaurantId=tenant;
  fixture.forecast.id=run;
  fixture.forecast.restaurant_id=tenant;
  for(const row of [...ingredients,...batches,...fixture.recipes]) row.restaurant_id=tenant;
  for(const row of [...fixture.recipes,...fixture.forecast.nights.flatMap(n=>n.dishes)]) {
    row.dish_id=row.dish_id.replace('91000000','92000000');
  }
  const timed=(label,sql)=>{
    const milliseconds=Number(q(`set role service_role;
select clock_timestamp() as started \\gset
select ${sql} as result \\gset
select extract(epoch from clock_timestamp()-:'started'::timestamptz)*1000;`));
    t.diagnostic(`${label}: ${milliseconds.toFixed(1)} ms`);
    assert.ok(milliseconds>0 && milliseconds<1000,`${label} took ${milliseconds} ms`);
  };
  const first=await prepareWasteRiskAssessment(client,fixture,id(4002));
  assert.equal(first.outcome.new_demands.length,1200);
  assert.equal(first.outcome.new_cases.length,400);
  timed('First waste_projection_commit',rpcSql('waste_projection_commit',first));
  timed('Frozen waste_projection_read',rpcSql('waste_projection_read',{
    target:tenant,cutoff:fixture.inventoryCutoff,batch_ids:batches.map(b=>b.id),at_time:fixture.assessedAt,
  }));
  const later=await prepareWasteRiskAssessment(client,fixture,id(4003));
  assert.equal(later.outcome.new_demands.length,0);
  assert.equal(later.outcome.new_cases.length,0);
  timed('Unchanged waste_projection_commit',rpcSql('waste_projection_commit',later));
  t.diagnostic(q(`select format('Synthetic payload bytes (JSON text): input %s, full result %s, compact result %s',
    octet_length(p.input::text),octet_length(p.result::text),octet_length(a.result::text))
    from public.waste_projection_assessment_payloads p join public.waste_projection_assessments a on a.id=p.assessment_id
    where a.restaurant_id='${tenant}' and a.request_id='${id(4002)}';`));
});

test('daily jobs fence expired leases, persist one envelope, and commit once', async () => {
  q(`create table public.pos_usage_jobs(
      restaurant_id uuid primary key,generation bigint,applied_publication_id uuid
    );
    create table public.pos_usage_settings(restaurant_id uuid primary key,enabled boolean);
    insert into public.pos_usage_jobs values ('${REST}',9,'${id(80)}');
    insert into public.pos_usage_settings values ('${REST}',true);`);

  const day = input.assessmentDate;
  const asService = sql => q(`set role service_role; select ${sql};`);
  const claimSql = `public.waste_projection_daily_claim('${REST}','${day}')`;
  const claim = () => JSON.parse(asService(claimSql));

  for (const role of ['anon', 'authenticated']) {
    bad(`set role ${role}; select ${claimSql};`, /permission denied/);
  }

  q(`insert into projection_private.waste_daily_jobs(restaurant_id,assessment_date,timing)
    values ('${REST}','${day}',jsonb_build_object(
      'ready_at',clock_timestamp()-interval '5 minutes',
      'deadline_at',clock_timestamp()+interval '10 minutes',
      'sync_buffer_minutes',60
    ));`);

  let job = claim();
  assert.equal(job.status, 'pending');
  assert.equal(claim().status, 'busy');

  q(`update projection_private.waste_daily_jobs set lease_until = clock_timestamp()-interval '1 second'
    where id='${job.id}';`);
  bad(`set role service_role; select public.waste_projection_daily_commit('${job.id}','${job.lease_token}');`,
    /expired or superseded/);

  const token = asService(`public.pos_sync_acquire('${REST}')`);
  asService(`public.pos_sync_release('${REST}','${token}')`);

  job = claim();
  const checkpoint = `public.waste_projection_daily_checkpoint('${job.id}','${job.lease_token}'`;
  const evidence = {
    rawTicketsSaved: true,
    syncRevision: token,
    usageJob: { generation: 9, applied_publication_id: id(80) },
    rows: [],
    startedAt: new Date(Date.now() - 4000).toISOString(),
    finishedAt: new Date(Date.now() - 3000).toISOString(),
    inventoryStartedAt: new Date(Date.now() - 2000).toISOString(),
  };

  bad(`set role service_role; select ${checkpoint},${lit({ ...evidence, rawTicketsSaved: false })});`,
    /stale or incomplete/);
  assert.equal(JSON.parse(asService(`${checkpoint},${lit(evidence)})`)).status, 'ready');

  job = claim();
  assert.equal(job.forecast_run_id, RUN);
  assert.equal(job.fallback, false);

  const prepared = await prepareWasteRiskAssessment(
    client, { ...input, assessedAt: new Date().toISOString() }, id(81)
  );
  assert.equal(prepared.correction, null);
  assert.equal(Object.hasOwn(prepared.snapshot, 'correctionSources'), false);
  prepared.outcome = { ...prepared.outcome, forecast_fallback: false };

  const save = `public.waste_projection_daily_save('${job.id}','${job.lease_token}'`;
  asService(`${save},${lit(prepared)})`);
  asService(`${save},${lit(prepared)})`);
  bad(`set role service_role; select ${save},${lit({ ...prepared, request_id: id(82) })});`,
    /changed daily/);

  const result = JSON.parse(asService(
    `public.waste_projection_daily_commit('${job.id}','${job.lease_token}')`
  ));
  assert.equal(result.status, 'completed');
  assert.equal(claim().assessment_id, result.assessment_id);
  assert.equal(q(`select (envelope is null and receipt is null) from projection_private.waste_daily_jobs
    where id='${job.id}';`), 't');

  q(`update projection_private.waste_daily_jobs set status='ready', receipt=${lit(evidence)}, assessment_id=null
    where id='${job.id}';`);
  for (let attempt = 0; attempt < 4; attempt++) {
    job = claim();
    const stale = { ...prepared, request_id: id(83 + attempt), expected_version: -1 };
    asService(`public.waste_projection_daily_save('${job.id}','${job.lease_token}',${lit(stale)})`);
    const rejected = JSON.parse(asService(
      `public.waste_projection_daily_commit('${job.id}','${job.lease_token}')`
    ));
    assert.equal(rejected.error, 'PT409');
    assert.equal(rejected.recalculations, Math.min(attempt + 1, 3));
    assert.equal(rejected.status, attempt < 3 ? 'ready' : 'failed');
  }
  assert.equal(claim().status, 'failed');
});

test('correction sources recover once and multi-source daily commits retain forecast provenance', async () => {
  const tenant = id(8101), run = id(8102), dish = id(8103), extraIngredient = id(8104), admin = id(8105);
  const disposal = id(8110), atBoundary = id(8111), afterBoundary = id(8112), unauthorized = id(8113);
  const day = input.assessmentDate, boundary = `${day}T00:00:00Z`;
  const firstNight = shift(day, 1), secondNight = shift(day, 2), revisedNight = shift(day, 3);
  const service = sql => q(`set role service_role; select ${sql};`);
  q(`insert into public.restaurants(id,user_id,name,operational_timezone)
      values('${tenant}','${OWNER}','Correction fixture','UTC');
    insert into public.profiles(id,role) values('${admin}','admin');
    insert into public.projection_restaurant_config(restaurant_id,enabled) values('${tenant}',true);
    insert into public.projection_setting_versions(restaurant_id,model_major,effective_at,settings)
      values('${tenant}',4,clock_timestamp(),'{"business_day_cutoff_minutes":0}');
    insert into public.projection_dishes(id,restaurant_id,style_category,forecastable)
      values('${dish}','${tenant}','Neutral',true);
    alter table public.projection_forecast_runs disable trigger user;
    alter table public.projection_forecast_nights disable trigger user;
    insert into public.projection_forecast_runs(id,restaurant_id,run_date,model_major,global_version_id,
      settings_snapshot,settings_digest,calibration_key,source_through,issued_at,trace)
    select '${run}','${tenant}',run_date,model_major,global_version_id,settings_snapshot,settings_digest,
      calibration_key,source_through,issued_at,trace from public.projection_forecast_runs where id='${RUN}';
    insert into public.projection_forecast_nights(restaurant_id,run_id,target_date,days_ahead,availability,expected,low,high,confidence,trace)
    select '${tenant}','${run}',target_date,days_ahead,availability,expected,low,high,confidence,trace
      from public.projection_forecast_nights where run_id='${RUN}';
    insert into public.projection_forecast_dishes(restaurant_id,run_id,target_date,dish_id,share,expected,low,high,confidence,trace)
    select '${tenant}','${run}',target_date,'${dish}',share,expected,low,high,confidence,trace
      from public.projection_forecast_dishes where run_id='${RUN}' and dish_id='${DISH}';
    alter table public.projection_forecast_runs enable trigger user;
    alter table public.projection_forecast_nights enable trigger user;
    insert into public.waste_confirmations(id,restaurant_id,status,invoice_item_id,confirmed_by,confirmed_at) values
      ('${disposal}','${tenant}','confirmed_wasted','${id(8114)}','${OWNER}','${boundary}'::timestamptz-interval '1 second'),
      ('${atBoundary}','${tenant}','confirmed_wasted','${BATCH}','${admin}','${boundary}'),
      ('${afterBoundary}','${tenant}','confirmed_wasted','${BATCH}','${OWNER}','${boundary}'::timestamptz+interval '1 second'),
      ('${unauthorized}','${tenant}','confirmed_wasted','${BATCH}','${id(8115)}','${boundary}'::timestamptz-interval '1 second');
    insert into public.projection_holiday_answer_versions(restaurant_id,business_date,revision,answer,actor_id) values
      ('${tenant}','${firstNight}',1,'closed','${OWNER}'),
      ('${tenant}','${secondNight}',1,'closed','${admin}'),
      ('${tenant}','${revisedNight}',1,'closed','${OWNER}'),
      ('${tenant}','${shift(day,-1)}',1,'closed','${OWNER}');`);

  const recover = `public.waste_projection_sweep_correction_sources('${tenant}')`;
  const record = `public.waste_projection_record_correction_source('${tenant}','${disposal}')`;
  const { localBin, localPsql, localDir, container } = projectionTestConnection();
  const args = localBin
    ? ['-h', localDir, '-p', '55462', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1']
    : ['exec', container, 'psql', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'];
  await Promise.all([recover, record].map(sql => promisify(execFile)(
    localBin ? localPsql : 'docker', [...args,'-c',`set role service_role; select ${sql};`],
    { timeout: 10000 }
  )));
  service(recover);
  const sources = () => JSON.parse(q(`select jsonb_object_agg(source_key,disposition)
    from projection_private.waste_correction_sources where restaurant_id='${tenant}';`));
  assert.equal(Object.keys(sources()).length, 8);
  assert.equal(sources()[`disposal:${unauthorized}`], 'unauthorized');
  assert.equal(sources()[`closure:${shift(day,-1)}:1`], 'elapsed');

  const base = {
    ...input, restaurantId: tenant, assessedAt: new Date().toISOString(),
    ingredients: input.ingredients.map(row => ({ ...row, restaurant_id: tenant })),
    batches: input.batches.map(row => ({ ...row, restaurant_id: tenant })),
    forecast: {
      ...input.forecast, id: run, restaurant_id: tenant,
      nights: input.forecast.nights.map(row => ({
        ...row, dishes: row.dishes.map(entry => ({ ...entry, dish_id: dish })),
      })),
    },
    recipes: input.recipes.map(row => ({ ...row, restaurant_id: tenant, dish_id: dish })),
    forecastFallback: false,
  };
  await commitWasteRiskAssessment(client, await prepareWasteRiskAssessment(client, base, id(8120)));
  const incoming = {
    ...base,
    ingredients: [...base.ingredients, { ...base.ingredients[0], id: extraIngredient }],
    batches: [...base.batches, { ...base.batches[0], id: id(8121), ingredient_id: extraIngredient }],
  };
  const token = service(`public.pos_sync_acquire('${tenant}')`);
  service(`public.pos_sync_release('${tenant}','${token}')`);
  const evidence = { syncRevision: token, rawTicketsSaved: true, rows: [], usageJob: null };
  q(`insert into projection_private.waste_daily_jobs(restaurant_id,assessment_date,timing,status,receipt,forecast_pinned,forecast_run_id)
    values ('${tenant}','${day}',jsonb_build_object('starts_at','${boundary}'),'ready',${lit(evidence)},true,'${run}');`);
  const build = async requestId => {
    const job = JSON.parse(service(`public.waste_projection_daily_claim('${tenant}',null)`));
    const key = `'${job.id}','${job.lease_token}'`;
    const correctionSources = JSON.parse(service(`public.waste_projection_daily_correction_sources(${key})`));
    const envelope = await prepareWasteRiskAssessment(client, {
      ...incoming, assessedAt: new Date().toISOString(), correctionSources,
    }, requestId);
    service(`public.waste_projection_daily_save(${key},${lit(envelope)})`);
    return { key, envelope };
  };
  const stale = await build(id(8122));
  q(`insert into public.projection_holiday_answer_versions(restaurant_id,business_date,revision,answer,actor_id)
    values('${tenant}','${revisedNight}',2,'open','${OWNER}');`);
  assert.equal(JSON.parse(service(`public.waste_projection_daily_commit(${stale.key})`)).error, 'PT409');
  assert.equal(q(`select count(*) from public.waste_projection_corrections where restaurant_id='${tenant}';`), '0');

  const { key, envelope } = await build(id(8123));
  const done = JSON.parse(service(`public.waste_projection_daily_commit(${key})`));
  assert.equal(done.status, 'completed');
  assert.equal(envelope.correction.length, 3);
  assert.deepEqual(envelope.outcome.closed_nights.map(row => [row.business_date,row.label]), [
    [firstNight,'closed_night'], [secondNight,'closed_night'],
  ]);
  const frozen = envelope.outcome.frozen.demands.filter(row => row.business_date === firstNight);
  assert.equal(frozen.length, 2);
  for (const row of frozen) {
    assert.equal(row.quantity, 0);
    assert.equal(row.basis.archived_night_low, input.forecast.nights[1].low);
    assert.equal(row.basis.run_id, run);
  }
  assert.equal((await commitWasteRiskAssessment(client,envelope)).duplicate, true);
  assert.equal(q(`select count(*) from public.waste_projection_corrections where restaurant_id='${tenant}';`), '3');
  assert.equal(sources()[`disposal:${disposal}`], 'applied');
  assert.equal(sources()[`disposal:${atBoundary}`], 'pending');
  assert.equal(sources()[`disposal:${afterBoundary}`], 'pending');
  assert.equal(sources()[`closure:${revisedNight}:1`], 'superseded');

  q(`insert into public.projection_holiday_answer_versions(restaurant_id,business_date,revision,answer,actor_id)
    values('${tenant}','${firstNight}',2,'open','${OWNER}');`);
  service(recover);
  assert.equal(sources()[`closure:${firstNight}:1`], 'superseded');
  assert.equal(q(`select assessment_id from projection_private.waste_correction_sources
    where restaurant_id='${tenant}' and source_key='closure:${firstNight}:1';`), done.assessment_id);
  q(`select public.purge_restaurant('${tenant}');`);
  assert.equal(q(`select count(*) from projection_private.waste_correction_sources where restaurant_id='${tenant}';`), '0');
});

test('a job without timely inventory is skipped and stays skipped', () => {
  const day = input.assessmentDate;
  q(`delete from projection_private.waste_daily_jobs where restaurant_id='${REST}';
    insert into projection_private.waste_daily_jobs(restaurant_id,assessment_date,timing)
    values ('${REST}','${day}',jsonb_build_object(
      'ready_at',clock_timestamp()-interval '5 minutes',
      'deadline_at',clock_timestamp()-interval '1 minute',
      'sync_buffer_minutes',60
    ));`);

  const sql = `set role service_role; select public.waste_projection_daily_claim('${REST}',null);`;
  assert.deepEqual(JSON.parse(q(sql)), { status: 'skipped' });
  assert.deepEqual(JSON.parse(q(sql)), { status: 'skipped', assessment_id: null });
  const reserve = `set role service_role; select public.waste_projection_daily_take_alert('${REST}');`;
  assert.deepEqual(JSON.parse(q(reserve)), {
    assessment_date: day, status: 'skipped', stage: 'inventory', reason: 'INVENTORY_DEADLINE_MISSED',
  });
  assert.equal(q(reserve), '');
});

test('the permanent result stays bounded with 1,000 old overdue batches', async t => {
  const day = input.assessmentDate;
  const base = { ...input.batches[0], received_date: shift(day, -30), remaining_qty: 2, unit_cost: 3 };
  const recent = { ...base, id: id(6000), use_by_date: shift(day, -7) };
  const current = { ...input.batches[0], id: id(6001) };
  const review = {
    ...current, id: id(6002), ingredient_id: null, remaining_qty: 4, unit: 'oz', unit_cost: null,
  };
  const recentReview = { ...review, id: id(6005), received_date: base.received_date, use_by_date: shift(day, -7) };
  const unknownReview = { ...review, id: id(6006), use_by_date: null };
  const oldReview = Array.from({ length: 1000 }, (_, index) => ({
    ...recentReview, id: id(7200 + index), use_by_date: shift(day, -8),
  }));
  const outsideWindow = { ...current, id: id(6003), use_by_date: shift(day, 8) };
  const depleted = { ...current, id: id(6004), remaining_qty: 0 };
  const beforeCutoff = [recent, current, review, recentReview, unknownReview, outsideWindow, depleted];
  const old = Array.from({ length: 1000 }, (_, index) => ({
    ...base, id: id(6100 + index), use_by_date: shift(day, -8),
    unit_cost: index === 0 ? null : base.unit_cost,
  }));
  const assessedAt = new Date().toISOString();
  const save = async (batches, requestId) => {
    const prepared = await prepareWasteRiskAssessment(client, { ...input, assessedAt, batches }, requestId);
    const { assessment_id: assessmentId } = await commitWasteRiskAssessment(client, prepared);
    return JSON.parse(q(`select jsonb_build_object(
      'compact',a.result, 'bytes',octet_length(a.result::text),
      'full_item_count',jsonb_array_length(p.result->'items'),
      'full_review_count',jsonb_array_length(p.result->'needs_review'),
      'full_overdue_count',(select count(*) from jsonb_array_elements(p.result->'items') item
        where item->>'status'='overdue')
    ) from public.waste_projection_assessments a
    join public.waste_projection_assessment_payloads p on p.assessment_id=a.id
    where a.id='${assessmentId}';`));
  };

  const small = await save([...beforeCutoff, old[1], oldReview[0]], id(6090));
  const large = await save([...beforeCutoff, ...old, ...oldReview], id(6091));
  assert.equal(large.compact.result_schema_version, 2);
  assert.deepEqual(large.compact.items.map(row => row.batch_id).sort(), [recent.id, current.id].sort());
  assert.equal(large.compact.items.find(row => row.batch_id === recent.id).status, 'overdue');
  assert.deepEqual(large.compact.needs_review.map(row => [
    row.batch_id, row.reason, row.stock_remaining_qty, row.stock_unit,
  ]).sort(), [review, recentReview, unknownReview].map(row => [row.id, 'link_ingredient', 4, 'oz']).sort());
  assert.deepEqual(large.compact.omitted_by_status, {
    overdue: { count: 1000, risk_value: 5994, unvalued_count: 1 },
    needs_review: { count: 1000, by_reason: { link_ingredient: 1000 } },
    outside_risk_window: { count: 1, risk_value: null, unvalued_count: 1 },
    depleted: { count: 1, risk_value: 0, unvalued_count: 0 },
  });
  assert.equal(large.full_item_count, 2007);
  assert.equal(large.full_review_count, 1003);
  assert.equal(large.full_overdue_count, 1001);
  assert.ok(large.bytes < 16_384 && large.bytes <= small.bytes + 128);
  t.diagnostic(`Permanent JSON bytes with 1 and 1,000 omitted overdue batches: ${small.bytes}, ${large.bytes}`);
});

test('fallback case coverage can extend only when the archive supplies the missing date', async () => {
  const prior = id(91), ingredient = id(92), batch = id(93);
  const day = input.assessmentDate;
  const missing = shift(day, 7);
  q(`alter table public.projection_forecast_runs disable trigger user;
    insert into public.projection_forecast_runs(id,restaurant_id,run_date,model_major,global_version_id,
      settings_snapshot,settings_digest,calibration_key,source_through,issued_at,trace)
    select '${prior}',restaurant_id,run_date-1,model_major,global_version_id,settings_snapshot,settings_digest,
      calibration_key,source_through-1,issued_at-interval '1 day',trace
    from public.projection_forecast_runs where id='${RUN}';
    alter table public.projection_forecast_runs enable trigger user;
    alter table public.projection_forecast_nights disable trigger user;
    insert into public.projection_forecast_nights(restaurant_id,run_id,target_date,days_ahead,availability,expected,low,high,confidence,trace)
      select restaurant_id,'${prior}',target_date-1,days_ahead,availability,expected,low,high,confidence,trace
      from public.projection_forecast_nights where run_id='${RUN}';
    alter table public.projection_forecast_nights enable trigger user;
    insert into public.projection_forecast_dishes(restaurant_id,run_id,target_date,dish_id,share,expected,low,high,confidence,trace)
      select restaurant_id,'${prior}',target_date-1,dish_id,share,expected,low,high,confidence,trace
      from public.projection_forecast_dishes where run_id='${RUN}';`);
  const archived = JSON.parse(q(`select to_jsonb(r) from public.projection_forecast_runs r where id='${prior}';`));
  const currentForecast = input.forecast;
  const priorForecast = { ...currentForecast, id: prior, run_date: shift(day, -1),
    source_through: shift(day, -2), issued_at: archived.issued_at,
    nights: currentForecast.nights.map(row => ({ ...row, business_date: shift(row.business_date, -1) })) };
  const make = (forecast, fallback) => ({
    ...input, assessedAt: new Date().toISOString(), forecast, forecastFallback: fallback,
    ingredients: [...input.ingredients, { ...input.ingredients[0], id: ingredient }],
    batches: [{ ...input.batches[0], id: batch, ingredient_id: ingredient, remaining_qty: 100, use_by_date: missing }],
    recipes: forecast.nights.map(row => ({
      restaurant_id: REST, business_date: row.business_date, dish_id: DISH, active: true, complete: true,
      portions: [{ ingredient_id: ingredient, quantity: 1, unit: 'lb' }],
    })),
  });

  const first = await prepareWasteRiskAssessment(client, make(priorForecast, true), id(94));
  assert.equal(first.outcome.new_cases[0].coverage_through, shift(day, 6));
  assert.equal(first.outcome.new_demands.some(row => row.business_date === missing), false);
  await commitWasteRiskAssessment(client, first);

  const next = await prepareWasteRiskAssessment(client, make(currentForecast, false), id(95));
  const corrupt = structuredClone(next);
  corrupt.outcome.frozen.demands = corrupt.outcome.frozen.demands.filter(row =>
    row.ingredient_id !== ingredient || row.business_date !== missing
  );
  await assert.rejects(commitWasteRiskAssessment(client, corrupt), /immutable/);
  await commitWasteRiskAssessment(client, next);
  assert.equal(q(`select count(*) from public.waste_projection_demands
    where restaurant_id='${REST}' and ingredient_id='${ingredient}' and business_date='${missing}';`), '1');
});

test('POS sync leases serialize sessions and stale releases cannot clear a successor', async () => {
  const call = sql => q(`set role service_role; select ${sql};`);
  const acquire = `public.pos_sync_acquire('${REST}')`;
  const release = token => `public.pos_sync_release('${REST}','${token}')`;
  for (const role of ['anon', 'authenticated']) {
    bad(`set role ${role}; select ${acquire};`, /permission denied/);
    bad(`set role ${role}; select ${release(id(99))};`, /permission denied/);
  }

  const { localBin, localPsql, localDir, container } = projectionTestConnection();
  const args = localBin
    ? ['-h', localDir, '-p', '55462', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1']
    : ['exec', container, 'psql', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'];
  const claim = () => promisify(execFile)(
    localBin ? localPsql : 'docker',
    [...args, '-c', `set role service_role; select ${acquire};`],
    { encoding: 'utf8', timeout: 10000 }
  );
  const claims = (await Promise.all([claim(), claim()])).map(result => result.stdout.trim());
  const tokens = claims.filter(Boolean);
  assert.equal(tokens.length, 1);
  const original = tokens[0];

  assert.equal(q(`select expires_at > clock_timestamp() + interval '300 seconds'
    from projection_private.pos_sync_leases where restaurant_id='${REST}';`), 't');
  q(`update projection_private.pos_sync_leases set expires_at=clock_timestamp() - interval '1 second'
    where restaurant_id='${REST}';`);
  const successor = call(acquire);
  assert.notEqual(successor, original);
  assert.ok(successor);
  call(release(original));
  assert.equal(call(acquire), '');
  call(release(successor));

  // Leave a lease for the next test to verify the restaurant cascade.
  assert.ok(call(acquire));
});

test('history cannot be edited or deleted; account purge removes every tenant storage row',()=>{
  bad(`update public.waste_projection_demands set record='{}' where restaurant_id='${REST}';`,/append-only/);
  bad(`delete from public.waste_projection_cases where restaurant_id='${REST}';`,/append-only/);
  q(`select public.purge_restaurant('${REST}');`);
  assert.equal(q(`select count(*) from projection_private.pos_sync_leases where restaurant_id='${REST}';`), '0');
  assert.equal(q(`select count(*) from projection_private.waste_daily_jobs where restaurant_id='${REST}';`), '0');
  for(const t of ['state','corrections','assessments','assessment_payloads','cases','demands']) assert.equal(q(`select count(*) from public.waste_projection_${t} where restaurant_id='${REST}';`),'0');
  const counts=JSON.parse(q(`select deleted_rows from public.projection_account_purge_log order by purged_at desc limit 1;`));
  assert.ok(counts.waste_projection_demands>=4);
  assert.equal(counts.waste_daily_jobs, 1);
  assert.equal(counts.pos_sync_leases, 1);
});

test('the surface switch and compact assessment reads stay isolated from the worker', async () => {
  const maple = id(8301), other = id(8302), admin = id(8303);
  const original = id(8304), compact = id(8305), foreign = id(8306);
  const batch = id(8307), pastDisposal = id(8308), pendingDisposal = id(8309);
  const day = input.assessmentDate, previous = shift(day, -1), boundary = `${day}T00:00:00Z`;
  const service = sql => JSON.parse(q(`set role service_role; select ${sql};`));
  const readSql = (restaurant, time = 'clock_timestamp()') =>
    `public.waste_projection_read_surface('${restaurant}',${time})`;
  const readSurface = (restaurant, time) => service(readSql(restaurant, time));
  const previewSql = (actor = admin, time = 'clock_timestamp()') =>
    `public.waste_projection_preview_surface('${maple}',${time},'${actor}')`;
  const shadowSql = `public.waste_projection_shadow_surface('${maple}',clock_timestamp())`;
  const rolloutSql = `public.waste_rollout_read('${maple}','${day}','${admin}')`;
  const setSwitch = (restaurant, enabled) =>
    service(`public.waste_projection_surface_switch('${restaurant}','${admin}',${enabled})`);
  const fallback = reason => ({ mode: 'legacy', reason });
  const statusSql = (restaurant = 'null', actor = admin) =>
    `public.waste_projection_admin_surface_status('${actor}',${restaurant})`;
  const readStatus = restaurant => service(statusSql(`'${restaurant}'`));

  q(`insert into public.restaurants(id,user_id,name,operational_timezone)
    values ('${maple}','${OWNER}','Maple reader fixture','UTC'), ('${other}','${OWNER}','Other reader fixture','UTC');
    insert into public.profiles(id,role,email) values ('${admin}','admin','waste-admin@example.com');
    insert into public.projection_restaurant_config(restaurant_id,enabled) values ('${maple}',true), ('${other}',true);
    insert into public.projection_setting_versions(restaurant_id,model_major,effective_at,settings) values
      ('${maple}',4,clock_timestamp(),'{"business_day_cutoff_minutes":0}'),
      ('${other}',4,clock_timestamp(),'{"business_day_cutoff_minutes":0}');
    insert into public.waste_projection_assessments(id,restaurant_id,request_id,assessment_date,inventory_cutoff,
      state_version,saved_at,input_digest,result) values
      ('${original}','${maple}','${id(8320)}','${previous}','${shift(previous,-1)}',1,
        statement_timestamp()-interval '1 second',repeat('a',64),'{"items":[]}'),
      ('${foreign}','${other}','${id(8321)}','${day}','${previous}',1,
        statement_timestamp()-interval '1 second',repeat('a',64),
        jsonb_build_object('result_schema_version',2,'restaurant_id','${other}','assessment_date','${day}',
          'inventory_cutoff','${previous}','items','[]'::jsonb,'needs_review','[]'::jsonb,'omitted_by_status','{}'::jsonb));
    insert into projection_private.waste_daily_jobs(restaurant_id,assessment_date,timing,status,assessment_id)
      values ('${maple}','${previous}',jsonb_build_object('starts_at','${previous}T00:00:00Z'),'completed','${original}'),
        ('${other}','${day}',jsonb_build_object('starts_at','${boundary}'),'completed','${foreign}');`);

  assert.equal(setSwitch(maple, 'null').enabled, false);
  assert.deepEqual(readSurface(maple), fallback('switch_off'));
  assert.deepEqual(readStatus(maple), {
    restaurant_id: maple, restaurant_name: 'Maple reader fixture', enabled: false,
    projections_enabled: true, latest_completed: { assessment_date: previous, compact: false },
    has_compact_assessment: false, updated_by: null, updated_at: null, updated_by_email: null,
  });
  assert.deepEqual(service(previewSql()), fallback('no_compact_assessment'));
  assert.equal(service(statusSql())[maple], undefined);
  bad(`set role service_role; select ${previewSql(OWNER)};`, /administrator/);
  assert.equal(readStatus(other).has_compact_assessment, true);
  bad(`set role service_role; select ${statusSql(`'${maple}'`, OWNER)};`, /administrator/);
  for (const role of ['anon','authenticated']) {
    bad(`set role ${role}; select ${readSql(maple)};`, /permission denied/);
    bad(`set role ${role}; select ${previewSql()};`, /permission denied/);
    bad(`set role ${role}; select ${shadowSql};`, /permission denied/);
    bad(`set role ${role}; select ${rolloutSql};`, /permission denied/);
    bad(`set role ${role}; select ${statusSql(`'${maple}'`)};`, /permission denied/);
    bad(`set role ${role}; select public.waste_projection_surface_switch('${maple}','${admin}',true);`, /permission denied/);
  }
  bad(`set role service_role; select public.waste_projection_surface_switch('${maple}','${OWNER}',true);`, /administrator/);
  assert.equal(setSwitch(maple, true).enabled, true);
  assert.deepEqual(readSurface(maple), fallback('no_compact_assessment'));
  assert.deepEqual(readSurface(other), fallback('switch_off'));
  const pinned = `'${q('select clock_timestamp();')}'::timestamptz`;

  q(`insert into public.waste_projection_assessments(id,restaurant_id,request_id,assessment_date,inventory_cutoff,
    state_version,saved_at,input_digest,result) values
    ('${compact}','${maple}','${id(8322)}','${day}','${previous}',2,clock_timestamp(),repeat('b',64),
      jsonb_build_object('result_schema_version',2,'restaurant_id','${maple}','assessment_date','${day}',
        'inventory_cutoff','${previous}','needs_review','[]'::jsonb,'omitted_by_status','{}'::jsonb,
        'items',jsonb_build_array(jsonb_build_object('batch_id','${batch}','visible',true,'risk_qty',2,'risk_value',6))));
    insert into projection_private.waste_daily_jobs(restaurant_id,assessment_date,timing,status,assessment_id)
    values ('${maple}','${day}',jsonb_build_object('starts_at','${boundary}'),'ready','${compact}');
    insert into public.waste_confirmations(id,restaurant_id,status,invoice_item_id,confirmed_by,confirmed_at,ingredient_name) values
      ('${pastDisposal}','${maple}','confirmed_wasted','${id(8323)}','${OWNER}','${boundary}'::timestamptz-interval '1 second','Previous stock'),
      ('${pendingDisposal}','${maple}','confirmed_wasted','${batch}','${OWNER}','${boundary}','Pending stock'),
      ('${id(8324)}','${other}','confirmed_wasted','${id(8325)}','${OWNER}','${boundary}','Foreign stock');`);
  assert.deepEqual(readSurface(maple), fallback('no_compact_assessment'));
  assert.equal(readStatus(maple).has_compact_assessment, false);

  q(`update projection_private.waste_daily_jobs set status='completed'
    where restaurant_id='${maple}' and assessment_date='${day}';`);
  assert.deepEqual(readSurface(maple, pinned), fallback('no_compact_assessment'));
  const readAt = `'${q('select clock_timestamp();')}'::timestamptz`;
  const view = readSurface(maple, readAt);
  assert.equal(view.assessment_id, compact);
  const status = readStatus(maple);
  assert.equal(status.enabled, true);
  assert.deepEqual(status.latest_completed, { assessment_date: day, compact: true });
  assert.equal(status.has_compact_assessment, true);
  assert.equal(status.updated_by, admin);
  assert.equal(status.updated_by_email, 'waste-admin@example.com');
  assert.ok(Number.isFinite(Date.parse(status.updated_at)));
  assert.equal(service(statusSql())[maple], true);
  assert.equal(view.business_date, day);
  assert.equal(view.inventory_cutoff, previous);
  assert.equal(new Date(view.inventory_boundary).toISOString(), `${day}T00:00:00.000Z`);
  assert.deepEqual(view.pending_disposals.map(row => row.confirmation_id), [pendingDisposal]);
  assert.equal(q(`select count(*) from public.waste_projection_assessment_payloads where restaurant_id='${maple}';`), '0');
  const readerView = await readWasteAssessment({ rpc: async (_name, args) => ({
    data: readSurface(args.target, `'${args.observed_at}'::timestamptz`),
  }) }, maple);
  assert.equal(readerView.assessment_id, compact);
  assert.equal(readerView.items[0].pending_disposal, true);
  assert.equal(readerView.items[0].risk_value, null);

  assert.equal(setSwitch(maple, false).enabled, false);
  assert.equal(service(statusSql())[maple], false);
  assert.deepEqual(readSurface(maple), fallback('switch_off'));
  const offStatus = readStatus(maple);
  assert.deepEqual(service(previewSql(admin, readAt)), view);
  assert.deepEqual(service(shadowSql.replace('clock_timestamp()', readAt)), view);
  const rollout = service(rolloutSql);
  assert.equal(rollout.assessment.id, compact);
  assert.ok(rollout.assessment.compact_bytes > 0);
  assert.equal(rollout.assessment.payload_bytes, null);
  assert.equal(rollout.jobs[0].status, 'completed');
  assert.equal(rollout.disposals.count, 1);
  assert.deepEqual(readStatus(maple), offStatus);
  assert.equal(q(`select enabled from public.projection_restaurant_config where restaurant_id='${maple}';`), 't');
  assert.equal(q(`select status from projection_private.waste_daily_jobs
    where restaurant_id='${maple}' and assessment_date='${day}';`), 'completed');

  assert.equal(setSwitch(maple, true).enabled, true);
  q(`update public.projection_restaurant_config set enabled=false where restaurant_id='${maple}';`);
  assert.deepEqual(readSurface(maple), fallback('projections_disabled'));
  assert.deepEqual(service(previewSql()), fallback('projections_disabled'));
  assert.deepEqual(service(shadowSql), fallback('projections_disabled'));
  assert.equal(readStatus(maple).projections_enabled, false);
  q(`select public.purge_restaurant('${maple}');`);
  assert.equal(q(`select count(*) from projection_private.waste_assessment_surface_switches where restaurant_id='${maple}';`), '0');
  bad(`set role service_role; select ${statusSql(`'${maple}'`)};`, /Restaurant unavailable/);
});

test('the surface reader uses the second occurrence of a repeated local cutoff', () => {
  const tenant = id(8340), admin = id(8341), assessment = id(8342);
  const day = '2026-10-31', cutoff = '2026-10-30', boundary = '2026-10-31T05:30:00Z';
  q(`insert into public.restaurants(id,user_id,name,operational_timezone)
      values ('${tenant}','${OWNER}','Reader clock fixture','America/New_York');
    insert into public.profiles(id,role) values ('${admin}','admin');
    insert into public.projection_restaurant_config(restaurant_id,enabled) values ('${tenant}',true);
    insert into public.projection_setting_versions(model_major,effective_at,settings)
      select 4,'2026-10-01T00:00:00Z',settings from public.projection_setting_versions
      where restaurant_id is null and model_major=4 order by effective_at desc limit 1;
    insert into public.projection_setting_versions(restaurant_id,model_major,effective_at,settings)
      values ('${tenant}',4,'2026-10-01T00:00:00Z','{"business_day_cutoff_minutes":90}');
    insert into public.waste_projection_assessments(id,restaurant_id,request_id,assessment_date,inventory_cutoff,
      state_version,saved_at,input_digest,result) values
      ('${assessment}','${tenant}','${id(8343)}','${day}','${cutoff}',1,'2026-10-31T08:00:00Z',repeat('a',64),
        jsonb_build_object('result_schema_version',2,'restaurant_id','${tenant}','assessment_date','${day}',
          'inventory_cutoff','${cutoff}','items','[]'::jsonb,'needs_review','[]'::jsonb,'omitted_by_status','{}'::jsonb));
    insert into projection_private.waste_daily_jobs(restaurant_id,assessment_date,timing,status,assessment_id)
      values ('${tenant}','${day}',jsonb_build_object('starts_at','${boundary}','timezone','America/New_York'),
        'completed','${assessment}');`);
  q(`set role service_role; select public.waste_projection_surface_switch('${tenant}','${admin}',true);`);
  const readAt = at => JSON.parse(q(`set role service_role;
    select public.waste_projection_read_surface('${tenant}','${at}');`));
  const before = readAt('2026-11-01T05:45:00Z');
  const after = readAt('2026-11-01T06:30:00Z');
  assert.equal(before.business_date, '2026-10-31');
  assert.equal(after.business_date, '2026-11-01');
  assert.equal(after.assessment_id, assessment);
  assert.equal(new Date(after.inventory_boundary).toISOString(), '2026-10-31T05:30:00.000Z');
});

test('Dish evidence moves out of saved tickets and respects the existing NFC lock and purge', () => {
  // This restaurant was seeded before the migration to exercise the backfill.
  const tenant = '20000000-0000-4000-8000-000000008801';
  const admin = '20000000-0000-4000-8000-000000000099';
  const token = id(8803);
  const now = q("select (now() at time zone 'America/New_York')::date;");
  const read = day => JSON.parse(q(`set role service_role;
    select public.waste_rollout_briefing('${tenant}','${day}','${admin}');`));
  const evidence = marker => ({ observed_at: now + 'T11:00:00Z', marker });
  const original = [{ title: 'Live Dish', waste_input: { mode: 'legacy', reason: 'switch_off' } }];
  const stored = day => JSON.parse(q(`select recommendations from public.ai_recommendations
    where restaurant_id='${tenant}' and generated_date='${day}';`));

  const migrated = read('2026-01-01');
  assert.equal(migrated.shadow.marker, 'migrated');
  assert.deepEqual(stored('2026-01-01'), [{ title: 'Migrated', waste_input: { mode: 'legacy' } }]);

  // Match the deployed save RPC's lock, upsert and return contract.
  q(`alter table public.restaurants add column nfc_token uuid;
    update public.restaurants set nfc_token = '${token}', deactivated_at = null where id='${tenant}';

    create function public.save_daily_recommendations(
      p_restaurant_id uuid, p_generated_date date, p_recommendations jsonb
    )
    returns table(saved boolean, locked boolean, tap_count bigint, first_tap_at timestamptz)
    language plpgsql set search_path = '' as $$
    declare taps bigint; first_tap timestamptz;
    begin
      perform pg_advisory_xact_lock(hashtextextended(p_restaurant_id::text, 0));
      select count(*), min(tapped_at) into taps, first_tap from public.nfc_tag_taps
        where restaurant_id = p_restaurant_id
          and (tapped_at at time zone 'America/New_York')::date = p_generated_date;
      if taps > 0 and exists (select 1 from public.ai_recommendations
          where restaurant_id = p_restaurant_id and generated_date = p_generated_date) then
        return query select false, true, taps, first_tap;
        return;
      end if;
      insert into public.ai_recommendations(restaurant_id,generated_date,recommendations)
      values (p_restaurant_id,p_generated_date,p_recommendations)
      on conflict (restaurant_id,generated_date) do update set recommendations=excluded.recommendations;
      return query select true, false, taps, first_tap;
    end;
    $$;

    create function public.get_staff_briefing(token uuid)
    returns table(restaurant_id uuid, restaurant_name text, recommendations jsonb)
    language sql stable security definer set search_path = '' as $$
      select r.id, r.name, (select ar.recommendations from public.ai_recommendations ar
        where ar.restaurant_id=r.id and ar.generated_date=(now() at time zone 'America/New_York')::date
        limit 1)
      from public.restaurants r where r.nfc_token=token;
    $$;`);

  // A request served by the old deployment still writes safe ticket JSON.
  const legacyPayload = [{ ...original[0], waste_shadow: evidence('old deployment') }];
  q(`set role service_role;
    select * from public.save_daily_recommendations('${tenant}','${now}',${lit(legacyPayload)});`);
  assert.deepEqual(stored(now), original);
  assert.deepEqual(read(now).shadow, evidence('old deployment'));

  const save = (recommendations, shadow) => q(`set role service_role;
    select saved || ':' || locked from public.save_daily_recommendations_with_waste_evidence(
      '${tenant}','${now}',${lit(recommendations)},${shadow === null ? 'null' : lit(shadow)});`);
  assert.equal(save(original, evidence('new deployment')), 'true:false');
  assert.deepEqual(stored(now), original);
  assert.deepEqual(read(now), {
    input: original[0].waste_input, shadow: evidence('new deployment'), titles: ['Live Dish'],
  });
  assert.deepEqual(JSON.parse(q(`set role anon; select recommendations from public.get_staff_briefing('${token}');`)), original);

  assert.equal(save(original, null), 'true:false');
  assert.equal(read(now).shadow, null);
  assert.equal(save(original, evidence('locked evidence')), 'true:false');
  q(`insert into public.nfc_tag_taps values ('${tenant}', '${now}T14:00:00Z');`);
  assert.equal(save([{ title: 'Rejected' }], evidence('rejected')), 'false:true');
  assert.deepEqual(stored(now), original);
  assert.deepEqual(read(now).shadow, evidence('locked evidence'));

  for (const role of ['anon', 'authenticated']) {
    bad(`set role ${role}; select * from projection_private.waste_dish_evidence;`, /permission denied/);
    bad(`set role ${role}; select public.waste_rollout_briefing('${tenant}','${now}','${admin}');`, /permission denied/);
    bad(`set role ${role}; select * from public.save_daily_recommendations_with_waste_evidence(
      '${tenant}','${now}','[]',null);`, /permission denied/);
  }
  bad(`set role service_role; select public.waste_rollout_briefing('${tenant}','${now}','${tenant}');`, /administrator/);

  q(`select public.purge_restaurant('${tenant}');`);
  assert.equal(q(`select count(*) from projection_private.waste_dish_evidence where restaurant_id='${tenant}';`), '0');
  assert.equal(q(`select deleted_rows->>'waste_dish_evidence' from public.projection_account_purge_log
    order by purged_at desc limit 1;`), '2');
});

test('daily dish appends are serialized and feature picks reach projection treatment', async () => {
  const tenant = id(9901), menuId = id(9902), job = id(9904), lease = id(9905);
  const today = '2026-11-28';
  const prior = { title: 'First dish', type: 'waste', description: 'Original copy', priority: 1 };
  const name = 'House Starter (Warm)';
  const candidate = { name, category: 'Small Plates', normalCategory: false, hasRecipe: true };
  const { tickets } = fillDishTickets({
    saved: [prior], normal: [], candidates: [candidate], menu: [candidate], history: [], day: today,
  });
  assert.equal(tickets[0].title, name);

  q(`insert into public.restaurants(id,name,operational_timezone) values ('${tenant}','Launch fixture','UTC');
    insert into public.ai_recommendations(restaurant_id,generated_date,recommendations) values
      ('${tenant}','${today}',${lit([prior])});
    insert into public.nfc_tag_taps values ('${tenant}','${today}T14:00:00Z');
    insert into public.menu_items(id,restaurant_id,name,created_at) values
      ('${menuId}', '${tenant}', '${name}', now());
    insert into public.projection_jobs(id,restaurant_id,business_date,model_major,job_kind)
      values ('${job}','${tenant}','${today}',4,'maintenance');
    insert into public.projection_job_leases(restaurant_id,job_id,token,expires_at)
      values ('${tenant}','${job}','${lease}',now()+interval '5 minutes');
    insert into public.projection_nightly_dish_facts(restaurant_id,business_date,dish_id,units,source_revision)
      select '${tenant}','${today}',id,6,'test' from public.projection_dishes where menu_item_id='${menuId}';`);
  const dishId = q(`select id from public.projection_dishes where menu_item_id='${menuId}';`);

  const call = (candidates, day = today) =>
    `select public.append_daily_dish_tickets('${tenant}','${day}',${lit(candidates)},'{}',null)`;
  const { localBin, localPsql, localDir, container } = projectionTestConnection();
  const run = sql => promisify(execFile)(localBin ? localPsql : 'docker', [
    ...(localBin ? ['-h', localDir, '-p', '55462'] : ['exec', container, 'psql']),
    '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql,
  ], { encoding: 'utf8', timeout: 30_000 });

  const first = run(`begin; set role service_role; ${call(tickets)}; select pg_sleep(0.2); commit;`);
  const second = run(`set role service_role; ${call([...tickets, { title: 'Third dish' }, { title: 'Fourth dish' }])};`);
  await Promise.all([first, second]);

  const saved = JSON.parse(q(`select recommendations from public.ai_recommendations
    where restaurant_id='${tenant}' and generated_date='${today}';`));
  assert.deepEqual(saved[0], prior);
  assert.equal(saved.length, 3);
  assert.equal(new Set(saved.map(ticket => ticket.title)).size, saved.length);
  assert.deepEqual(saved.slice(1).map(ticket => ticket.title), [name, 'Third dish']);
  assert.deepEqual(recommendationHistory([{ generated_date: today, recommendations: saved }])
    .find(entry => entry.title === name), { date: today, title: name });

  q(`set role service_role; select public.projection_refresh_treatments('${job}','${lease}','${today}');`);
  assert.equal(q(`select recommended from public.projection_nightly_dish_facts where dish_id='${dishId}';`), 't');

  const shortDay = '2026-11-29';
  assert.equal(JSON.parse(q(`set role service_role; ${call(tickets, shortDay)};`)).alert_short, true);
  assert.equal(JSON.parse(q(`set role service_role; ${call(tickets, shortDay)};`)).alert_short, false);
  bad(`set role authenticated; ${call(tickets)};`, /permission denied/);
});

test('inventory issue commit deduplicates alerts, resolves repaired lines and preserves review entries', () => {
  const tenant = id(9901), ingredient = id(9910), line = id(9911);
  const issue = {
    key: `invoice:${line}`, reason: 'invoice_conversion_required',
    ingredient_id: ingredient, ingredient_name: 'Tomatoes', invoice_item_id: line,
    from_unit: 'can', to_unit: 'fl oz',
  };
  const recipe = { key: 'recipe:1', reason: 'recipe_usage_conversion_required', ingredient_id: ingredient };

  const rpc = issues => `select public.commit_inventory_build_with_conversion_issues(
    '${tenant}', public.begin_inventory_build('${tenant}'),
    ${lit([{ ingredient_id: ingredient }])}, null, ${lit(issues)});`;
  const rebuild = issues => JSON.parse(q(`set role service_role; ${rpc(issues)}`));

  assert.equal(rebuild([issue, recipe]).alerts.length, 2);
  assert.deepEqual(rebuild([issue, recipe]).alerts, []);
  assert.equal(q(`select inventory_incomplete from public.current_inventory where restaurant_id='${tenant}';`), 't');
  assert.equal(rebuild([]).inventory.rows, 1);
  assert.equal(q(`select count(*) from public.inventory_conversion_issues where resolved_at is not null;`), '2');
  assert.equal(q(`select inventory_incomplete from public.current_inventory where restaurant_id='${tenant}';`), 'f');
  assert.deepEqual(rebuild([issue, recipe]).alerts, [recipe]);

  const review = { issue_key: issue.key, reason: issue.reason, ingredient_id: ingredient };
  assert.deepEqual(JSON.parse(q(`select projection_private.compact_waste_assessment_result(
    ${lit({ items: [], needs_review: [review] })},'2026-11-28','[]') -> 'needs_review';`)), [review]);
  bad(`set role authenticated; ${rpc([issue])}`, /permission denied/);

  q(`select public.purge_restaurant('${tenant}');`);
  assert.equal(q(`select count(*) from public.inventory_conversion_issues where restaurant_id='${tenant}';`), '0');
  assert.equal(q(`select count(*) from projection_private.dish_generation_days where restaurant_id='${tenant}';`), '0');
});

test('admin replacement checks the first NFC tap under the shared lock and then appends', async () => {
  const tenant = id(9920);
  const admin = '20000000-0000-4000-8000-000000000099';
  const day = '2026-11-28';
  const original = { title: 'Original', priority: 1 };
  const full = [original, { title: 'Second', priority: 2 }, { title: 'Third', priority: 3 }];
  q(`insert into public.restaurants(id,name,operational_timezone) values ('${tenant}','Admin Dish fixture','UTC');
    insert into public.ai_recommendations(restaurant_id,generated_date,recommendations)
    values ('${tenant}','${day}',${lit(full)});`);

  const call = (candidates, actor = admin, evidence = null) =>
    `select public.save_admin_daily_dish_tickets('${tenant}','${day}',${lit(candidates)},'{}',${lit(evidence)},'${actor}')`;
  const append = candidates =>
    `select public.append_daily_dish_tickets('${tenant}','${day}',${lit(candidates)},'{}',null)`;
  const saved = () => JSON.parse(q(`select recommendations from public.ai_recommendations
    where restaurant_id='${tenant}' and generated_date='${day}';`));
  const asService = sql => JSON.parse(q(`set role service_role; ${sql};`));

  bad(`set role authenticated; ${call([{ title: 'Denied' }])};`, /permission denied/);
  bad(`set role service_role; ${call([{ title: 'Denied' }], tenant)};`, /requires an administrator/);
  assert.deepEqual(asService(append([{ title: 'Cron' }])).recommendations, full);
  const kept = { recommendations: full, added: 0, alert_short: false,
    replaced: false, reason: 'fewer_dishes_available' };
  assert.deepEqual(asService(call([])), kept);
  assert.deepEqual(asService(call([
    { title: 'One dish' }, { title: ' one dish ' }, { title: ' ' }, { title: 42 },
  ])), kept);
  assert.deepEqual(saved(), full);

  const replacement = [
    { title: 'New briefing', waste_input: { mode: 'legacy' } },
    { title: 'New second' },
    { title: 'New third' },
  ];
  const evidence = { observed_at: `${day}T14:00:00Z`, marker: 'before tap' };
  const result = asService(call(replacement, admin, evidence));
  assert.equal(result.replaced, true);
  assert.equal(result.reason, null);
  const replacedPicks = replacement.map((ticket, index) => ({ ...ticket, priority: index + 1 }));
  assert.deepEqual(saved(), replacedPicks);
  const shortResult = asService(call([{ title: 'Unrelated dish' }], admin, { ...evidence, marker: 'discard' }));
  assert.equal(shortResult.reason, 'fewer_dishes_available');
  assert.deepEqual(shortResult.recommendations, replacedPicks);
  assert.deepEqual(saved(), replacedPicks);

  // Seed a partial briefing to exercise appending after the tap wins the lock.
  const prefix = replacedPicks.slice(0, 1);
  q(`update public.ai_recommendations set recommendations=${lit(prefix)}
    where restaurant_id='${tenant}' and generated_date='${day}';`);

  const { localBin, localPsql, localDir, container } = projectionTestConnection();
  const run = sql => promisify(execFile)(localBin ? localPsql : 'docker', [
    ...(localBin ? ['-h', localDir, '-p', '55462'] : ['exec', container, 'psql']),
    '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql,
  ], { encoding: 'utf8', timeout: 30_000 });

  const lockKey = `hashtextextended('${tenant}', 0)`;
  const tap = run(`begin; select pg_advisory_xact_lock(${lockKey});
    insert into public.nfc_tag_taps values ('${tenant}', '${day}T14:01:00Z');
    select pg_sleep(0.6); commit;`);

  try {
    let tapHoldsLock = false;
    for (let attempt = 0; attempt < 15 && !tapHoldsLock; attempt++) {
      tapHoldsLock = q(`select not pg_try_advisory_xact_lock(${lockKey});`) === 't';
    }
    assert.equal(tapHoldsLock, true);
    const { stdout } = await run(`set role service_role; ${call([replacement[0], { title: 'Added A' }, { title: 'Added B' }])};`);
    const tappedResult = JSON.parse(stdout);
    assert.equal(tappedResult.replaced, false);
    assert.equal(tappedResult.reason, 'tag_already_tapped');
    assert.equal(tappedResult.added, 2);
  } finally {
    await tap;
  }

  assert.deepEqual(saved(), [...prefix, { title: 'Added A', priority: 2 }, { title: 'Added B', priority: 3 }]);
  assert.equal(q(`select evidence->>'marker' from projection_private.waste_dish_evidence
    where restaurant_id='${tenant}' and generated_date='${day}';`), 'before tap');
  assert.deepEqual(asService(call([{ title: 'Too late' }])).recommendations, saved());
});

test('an empty briefing stays regenerable and on-demand claims are hourly per restaurant', async () => {
  const tenant = id(9950), day = '2026-11-29', priorDay = '2026-11-28';
  q(`insert into public.restaurants(id,name,operational_timezone) values ('${tenant}','Empty Dish fixture','UTC');`);
  const append = candidates =>
    `select public.append_daily_dish_tickets('${tenant}','${day}',${lit(candidates)},'{}',null)`;
  const claim = date => `select public.claim_on_demand_dish_generation('${tenant}','${date}')`;
  const asService = sql => JSON.parse(q(`set role service_role; ${sql};`));

  assert.deepEqual(asService(append([])), { recommendations: [], added: 0, alert_short: true });
  assert.equal(asService(append([])).alert_short, false);
  assert.equal(q(`select count(*) from public.ai_recommendations where restaurant_id='${tenant}';`), '0');
  bad(`set role authenticated; ${claim(day)};`, /permission denied/);

  assert.equal(asService(claim(priorDay)).allowed, true);
  assert.equal(asService(claim(day)).allowed, false);
  q(`update projection_private.dish_generation_days set on_demand_started_at=now()-interval '1 hour'
    where restaurant_id='${tenant}' and generated_date='${priorDay}';`);

  const { localBin, localPsql, localDir, container } = projectionTestConnection();
  const run = () => promisify(execFile)(localBin ? localPsql : 'docker', [
    ...(localBin ? ['-h', localDir, '-p', '55462'] : ['exec', container, 'psql']),
    '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `set role service_role; ${claim(day)};`,
  ], { encoding: 'utf8', timeout: 30_000 });

  const claims = await Promise.all([run(), run()]);
  assert.equal(claims.filter(({ stdout }) => JSON.parse(stdout).allowed).length, 1);
  assert.equal(asService(claim(day)).allowed, false);
  const saved = asService(append([{ title: 'New dish' }]));
  assert.equal(saved.added, 1);
  assert.deepEqual(asService(claim(day)), { allowed: false, recommendations: saved.recommendations });
});

test('confirmed conversions support cans on either side while rejecting unknown units', () => {
  q(`begin;
    insert into public.ingredient_unit_conversions(from_unit,to_unit)
      values ('can','fl oz'), ('lb','can');
    rollback;`);
  bad(`insert into public.ingredient_unit_conversions(from_unit,to_unit)
    values ('unknown','can');`, /ingredient_unit_conversions_from_unit_check/);
  bad(`insert into public.ingredient_unit_conversions(from_unit,to_unit)
    values ('can','unknown');`, /ingredient_unit_conversions_to_unit_check/);
});

test('conversion basis accepts reviewed estimates and preserves existing bases', () => {
  q(`begin;
    insert into public.ingredient_unit_conversions(from_unit,to_unit,basis)
      values ('can','fl oz','reviewed_estimate'), ('can','fl oz','estimated'),
             ('can','fl oz','package_label'), ('can','fl oz','measured');
    rollback;`);
  bad(`insert into public.ingredient_unit_conversions(from_unit,to_unit,basis)
    values ('can','fl oz','unrecognized');`, /ingredient_unit_conversions_basis_check/);
});

test('projection enablement blocks tracking changes and re-links at preview and apply', () => {
  const tenant=id(9930), first=id(9931), second=id(9932), invoice=id(9933), line=id(9934), actor=id(9935);
  q(`insert into public.restaurants(id,name) values ('${tenant}','Inventory edit fixture');
    insert into public.profiles(id,role) values ('${actor}','admin');
    insert into public.ingredients(id,restaurant_id,name,unit,standard_unit,last_price)
      values ('${first}','${tenant}','Sauce','lb','lb',16), ('${second}','${tenant}','Tomato','oz','oz',1);
    insert into public.inventory_count_lines values ('${id(9936)}','${tenant}','${first}',2,'lb');
    insert into public.component_ingredients values ('${id(9937)}','${first}',1,'lb');
    insert into public.invoices values ('${invoice}','${tenant}');
    insert into public.invoice_items values ('${line}','${invoice}','${first}','Tomato with basil','lb',1);`);
  const preview = (ingredient, item) => `public.admin_inventory_edit_preview('${tenant}','${ingredient}',${item})`;
  const asService = sql => JSON.parse(q(`set role service_role; select ${sql};`));
  const unitPreview = preview(first, 'null');
  const linkPreview = preview(second, `'${line}'`);
  const unitVersion = asService(unitPreview).version;
  const linkVersion = asService(linkPreview).version;

  q(`insert into public.projection_restaurant_config(restaurant_id,enabled) values ('${tenant}',true);`);
  for (const read of [unitPreview, linkPreview]) {
    assert.match(asService(read).state.blocked, /projections are enabled/);
    bad(`set role authenticated; select ${read};`, /permission denied/);
  }
  const apply = (ingredient, item, expected, changes) =>
    `public.admin_inventory_edit_apply('${tenant}','${ingredient}',${item},'${expected}',${lit(changes)},'${actor}','Reviewer','fixture evidence')`;
  const tracking = apply(first, 'null', unitVersion, { unit:'oz',lastPrice:1 });
  const relink = apply(second, `'${line}'`, linkVersion, { destination:second });
  for (const edit of [tracking, relink]) {
    bad(`set role service_role; select ${edit};`, /projections are enabled/);
  }
  assert.equal(q(`select unit from public.ingredients where id='${first}'`), 'lb');
  assert.equal(q(`select ingredient_id from public.invoice_items where id='${line}'`), first);
  assert.equal(q(`select quantity from public.inventory_count_lines where id='${id(9936)}'`), '2');
  assert.equal(q(`select count(*) from public.admin_audit_log where target_restaurant_id='${tenant}'`), '0');

  q(`update public.projection_restaurant_config set enabled=false where restaurant_id='${tenant}'`);
  const changes = { unit:'oz', lastPrice:1, recipes:[{ id:id(9937),quantity:16 }],
    counts:[{ id:id(9936),quantity:32 }], rules:[], conversions:[], workspace:null, onHand:[], waste:[] };
  asService(apply(first, 'null', asService(unitPreview).version, changes));
  assert.equal(q(`select unit || ':' || last_price from public.ingredients where id='${first}'`), 'oz:1');
  assert.equal(q(`select unit || ':' || quantity from public.inventory_count_lines where id='${id(9936)}'`), 'oz:32');
  assert.equal(q(`select unit || ':' || quantity from public.component_ingredients where id='${id(9937)}'`), 'oz:16');
  const beforeLink = asService(linkPreview).version;
  q(`update public.invoice_items set quantity=2 where id='${line}'`);
  bad(`set role service_role; select ${apply(second, `'${line}'`, beforeLink, {})};`, /after the preview/);
  asService(apply(second, `'${line}'`, asService(linkPreview).version, { destination:second }));
  assert.equal(q(`select ingredient_id from public.invoice_items where id='${line}'`), second);
});

test('an open inventory edit fences its restaurant and lets another restaurant commit inventory', async () => {
  const tenant = id(9960), other = id(9961), ingredient = id(9962), otherIngredient = id(9963), actor = id(9964);
  q(`insert into public.restaurants(id,name) values ('${tenant}','Editing fixture'), ('${other}','Independent fixture');
    insert into public.profiles(id,role) values ('${actor}','admin');
    insert into public.ingredients(id,restaurant_id,name,unit,standard_unit,last_price)
      values ('${ingredient}','${tenant}','Sauce','lb','lb',16),
        ('${otherIngredient}','${other}','Tomato','oz','oz',1);`);
  const service = sql => q(`set role service_role; select ${sql};`);
  const preview = () => JSON.parse(service(
    `public.admin_inventory_edit_preview('${tenant}','${ingredient}',null)`
  )).version;
  const apply = (version, unit, price) => `public.admin_inventory_edit_apply(
    '${tenant}','${ingredient}',null,'${version}',${lit({
      unit, lastPrice: price, recipes: [], counts: [], rules: [], conversions: [], workspace: null, onHand: [], waste: [],
    })},'${actor}','Reviewer','fixture evidence')`;
  const begin = restaurant => `public.begin_inventory_build('${restaurant}')`;
  const commit = (restaurant, token, item) => `public.commit_inventory_build(
    '${restaurant}',${token},${lit([{ ingredient_id: item }])},null)`;
  const oldToken = service(begin(tenant));
  const edit = apply(preview(), 'oz', 1);

  const { localBin, localPsql, localDir, container } = projectionTestConnection();
  const args = localBin
    ? ['-h', localDir, '-p', '55462']
    : ['exec', '-i', container, 'psql'];
  const session = spawn(localBin ? localPsql : 'docker',
    [...args, '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'],
    { stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 });
  let stdout = '', stderr = '';
  session.stdout.setEncoding('utf8');
  session.stderr.setEncoding('utf8');
  session.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => session.once('close', resolve));
  const held = new Promise((resolve, reject) => {
    session.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('EDIT_HELD')) resolve();
    });
    session.once('error', reject);
    session.once('close', () => reject(new Error(`Edit did not reach its hold point: ${stderr}`)));
    session.stdin.on('error', reject);
  });
  session.stdin.write(`begin; set local role service_role; select ${edit};\n\\echo EDIT_HELD\n`);
  let probesPassed = false;
  try {
    await held;
    const result = JSON.parse(q(`set lock_timeout='400ms'; set role service_role;
      select ${commit(other, begin(other), otherIngredient)};`));
    assert.equal(result.rows, 1);
    assert.equal(q(`select ingredient_id from public.current_inventory where restaurant_id='${other}'`), otherIngredient);
    bad(`set lock_timeout='400ms'; set role service_role; select ${begin(tenant)};`, /lock timeout/);
    probesPassed = true;
  } finally {
    session.stdin.end(probesPassed ? 'commit;\n' : 'rollback;\n');
    const exit = await closed;
    if (probesPassed) assert.equal(exit, 0, stderr);
  }
  assert.equal(q(`select unit from public.ingredients where id='${ingredient}'`), 'oz');
  bad(`set role service_role; select ${commit(tenant, `'${oldToken}'`, ingredient)};`, /INVENTORY_BUILD_CHANGED/);

  const lease = service(`public.pos_sync_acquire('${tenant}')`);
  try {
    bad(`set role service_role; select ${apply(preview(), 'lb', 16)};`, /POS sync is in progress/);
  } finally {
    service(`public.pos_sync_release('${tenant}','${lease}')`);
  }
  assert.equal(q(`select unit from public.ingredients where id='${ingredient}'`), 'oz');
});