-- Synthetic G5 load fixture for an empty CI database only.
INSERT INTO coin(id,name,symbol,decimals,initial_supply,max_supply,description,image,website,telegram,twitter,discord,screenshots,admins,admin_count,distributed,created_by,timestamp,circulating_supply,burned,holders,minted,meme_id,kind,excluded_holders)
 SELECT '0x'||lpad(to_hex(i),64,'0'), repeat('N',64),repeat('A',16),18,1000000000,1000000000,repeat('d',500),repeat('i',256),repeat('w',256),repeat('t',256),repeat('x',256),repeat('c',256),'{}','{}',0,0,repeat('a',64),now(),1000000000,0,case when i=20 then 150000 else 0 end,0,i::text,'CLASSIC','{}' FROM generate_series(1,101) i;
INSERT INTO account_balance(id,address,balance,coin_id) SELECT i::text,'0x'||lpad(to_hex(i),64,'0'),1000,'0x'||lpad(to_hex(20),64,'0') FROM generate_series(1,150000) i;
INSERT INTO transfer(id,block_number,timestamp,"from","to",amount,coin_id) SELECT i::text,i,date_trunc('second',now()),'x','y',i,'0x'||lpad(to_hex(20),64,'0') FROM generate_series(1,3000000) i;
ANALYZE coin;
ANALYZE account_balance;
ANALYZE transfer;
