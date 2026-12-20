const mongoose = require('mongoose');
const participant = new mongoose.Schema({
  user: {type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},
  username:String, score:Number, hits:Number, accuracy:Number
},{_id:false});
const schema=new mongoose.Schema({
  matchId:{type:String,unique:true,required:true},
  season:{type:Number,default:1},
  players:[participant],
  winner:{type:mongoose.Schema.Types.ObjectId,ref:'User',default:null},
  reason:String, endedAt:{type:Date,default:Date.now}
});
schema.index({'players.user':1,endedAt:-1});
module.exports=mongoose.model('ClashMatch',schema);
