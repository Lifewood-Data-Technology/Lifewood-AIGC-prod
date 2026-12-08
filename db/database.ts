export interface DatabaseResult<T = Record<string,unknown>> {
 results:T[]; success:boolean; meta:{changes:number;last_row_id?:number;duration?:number;[key:string]:unknown};
}
export interface DatabaseStatement {
 bind(...values:unknown[]):DatabaseStatement;
 first<T=Record<string,unknown>>(column?:string):Promise<T|null>;
 all<T=Record<string,unknown>>():Promise<DatabaseResult<T>>;
 run<T=Record<string,unknown>>():Promise<DatabaseResult<T>>;
 raw<T=unknown[]>():Promise<T[]>;
}
import type { FieldPacket, PoolConnection, RowDataPacket } from "mysql2/promise";

export interface NativeReader {
 execute<T extends RowDataPacket[]>(sql:string, values?:(string|number|Buffer|null)[]):Promise<[T, FieldPacket[]]>;
}

export interface Database {
 readSnapshot?<T>(work:(db:Database, native:NativeReader)=>Promise<T>):Promise<T>;
 prepare(sql:string):DatabaseStatement;
 batch<T=Record<string,unknown>>(statements:DatabaseStatement[]):Promise<DatabaseResult<T>[]>;
 atomicBatch?<T=Record<string,unknown>>(statements:DatabaseStatement[], before?:NativeBatchHook, after?:NativeBatchHook):Promise<DatabaseResult<T>[]>;
 exec(sql:string):Promise<{count:number;duration:number}>;
}
export type NativeBatchHook = (connection: PoolConnection) => Promise<void>;
